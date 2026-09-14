#!/usr/bin/env node
// Minimal log-based alerting for the MANAGED environment only
// (platform/docs/plans/plan-knowhow-phase-3.md, Phase 4, "'Structured log is
// the alerting hook,' stated honestly" and "Phase 5's contract-step gate has
// an owner"). This system has NO alerting/paging infrastructure today
// (confirmed by that plan section, and by grepping this repo — there is no
// pino/winston/Sentry/PagerDuty wiring anywhere) — this script is that
// plan's own small, disclosed deliverable for the managed environment, not
// an assumed inheritance. Self-hosted-enterprise alerting remains the
// customer's own operational responsibility (same plan section); this
// script is never shipped/run against a customer's own deployment.
//
// What it does, exactly as the plan calls for ("even a minimal
// grep-and-notify cron against the centralized log destination"):
//   1. Reads recent lines from apps/server's own centralized log
//      destination — this deployment's default Docker json-file log for the
//      `server` compose service (docs/ops/hosting.md Decision 1: one host,
//      one `docker compose` stack per environment; there is no separate log
//      aggregator wired up anywhere in this repo, so "the centralized log
//      destination Phase 3's audit trail already writes to" IS this
//      container's own stdout/stderr, per that plan section's own
//      parenthetical: "wherever apps/server's own structured logs already
//      ship"). Read via `docker compose ... logs`, not `journalctl`:
//      docs/ops/hosting.md's systemd unit (infra/ansible/roles/knowhow) is
//      `Type=oneshot` and only runs `docker compose up -d` — journalctl only
//      ever captures that one-shot invocation's own output, never the
//      long-running server container's stdout, which Docker's own
//      (default json-file) logging driver owns instead.
//   2. Greps those lines for the four Phase 4 cutover events the plan names
//      as paging-worthy (PAGING_LOG_EVENTS below) — deliberately excluding
//      cutover_resumed_after_interruption/cutover_concurrent_invocation_rejected,
//      which the plan states are non-paging (recovery-path-expected /
//      guard-working-as-intended, respectively).
//   3. Performs a basic HTTP reachability check against this deployment's
//      own `/health` route — the thing that actually catches a dead cutover
//      script per Phase 4 step 2's crash-recovery gap ("the cutover script
//      process itself ... can be killed non-gracefully ... the deployment
//      stays down until a human notices"): if the process isn't up, no
//      cutover event of any kind will ever be logged, so per-event log
//      matching alone can't catch this failure mode.
//   4. Exits non-zero and prints one notify-worthy line per finding when
//      anything is found; exits 0 and prints a one-line "OK" summary
//      otherwise — suitable for a cron wrapper to alert on (see "Wiring
//      into a real notification channel" below).
//
// Usage (intended invocation — a cron entry on the managed host, same shape
// as this package.json's other operator-run tools/*.ts scripts, e.g.
// "migrate:oidc-to-tier1-sso": "tsx tools/migrate-oidc-to-tier1-sso.ts";
// this script's own entry is "ops:managed-alert-check"):
//   */5 * * * * cd /opt/knowhow && pnpm ops:managed-alert-check || <notify>
//
// (`tools/` ships as TypeScript source in this repo, run via `tsx` — not a
// separately-compiled artifact, exactly like every other operator-run
// tools/*.ts script.)
//
// Config (env vars, all optional — defaults match docs/ops/hosting.md's own
// managed-environment values, e.g. infra/ansible/group_vars/all.yml's
// knowhow_install_dir/knowhow_compose_project):
//   MANAGED_ALERT_COMPOSE_PROJECT   default "knowhow"
//   MANAGED_ALERT_COMPOSE_SERVICE   default "server"
//   MANAGED_ALERT_INSTALL_DIR       default "/opt/knowhow" (cwd for `docker compose`)
//   MANAGED_ALERT_LOG_WINDOW_MINUTES default "10" (should exceed the cron interval)
//   MANAGED_ALERT_HEALTH_URL        default "http://127.0.0.1:3630/health"
//                                   (accounts/adapters/http's always-200-if-up
//                                   liveness route — see accounts-http-server.ts
//                                   — not `/ready`, which additionally depends on
//                                   the DB and would conflate "process is up" with
//                                   "DB is reachable", a different failure mode)
//   MANAGED_ALERT_HEALTH_TIMEOUT_MS default "10000"
//
// Wiring into a real notification channel — NOW DONE by `infra/ansible/roles/alerting/`
// (2026-09-09 plan-audit fix; this comment used to describe this as an open operator TODO,
// which is stale now that the role exists). This script's own contract is still deliberately
// just "exit 0 silently, or print notify-worthy lines to stderr and exit non-zero" — the same
// shape every other exit-code-gated check in this repo's tools/ already uses (e.g.
// tools/smoke-connector-health.mjs) — this file itself never hardcodes a webhook URL/address/
// token, by design. `infra/ansible/roles/alerting/templates/managed-alert-check.sh.j2` is the
// actual wrapper that wires this script's exit code to a real notification channel: a
// dead-man's-switch healthcheck ping (e.g. healthchecks.io), sent ONLY on a clean exit — the
// same mechanism `infra/ansible/roles/backup/` already established for the nightly backup. See
// that role's own README.md for the full design and the induced-failure drill that proves the
// chain actually fires end-to-end.

import { execFileSync } from "node:child_process";

/** The four events Phase 4 of the plan names as paging-worthy — all four
 * get identical treatment ("'Structured log is the alerting hook,' stated
 * honestly"). Exported so the unit test can assert against the same list
 * this script actually scans for, rather than a hand-duplicated copy. */
export const PAGING_LOG_EVENTS = [
  "cutover_write_access_check_failed",
  "cutover_tenant_quarantined",
  "cutover_aborted",
  "cutover_topology_check_failed",
] as const;

/** Deliberately NOT scanned for — the plan states both are non-paging:
 * `cutover_resumed_after_interruption` is an expected, non-urgent event on
 * the recovery path (already covered by the deployment-unreachable check
 * below); `cutover_concurrent_invocation_rejected` is a safety guard
 * succeeding as designed, not a failure. Exported only so the unit test can
 * assert these are genuinely excluded, not merely "not currently matching
 * by accident". */
export const NON_PAGING_LOG_EVENTS = [
  "cutover_resumed_after_interruption",
  "cutover_concurrent_invocation_rejected",
] as const;

export interface AlertMatch {
  /** The paging event name, or a synthetic event name for non-log-based
   * checks (e.g. "deployment_unreachable"). */
  event: string;
  /** The offending log line, or a human-readable detail for non-log-based
   * checks. */
  detail: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Pure log-line scanner — no I/O, so it's directly unit-testable without a
 * real log source. Matches each of PAGING_LOG_EVENTS as a whole token (word
 * boundary on both sides), not a bare substring: this repo has no
 * structured/JSON logger (main.ts's own console.error("licensing: ...", {})
 * shape, mirrored by every other structured log in this codebase, prints via
 * Node's default util.inspect, not JSON) so a line's exact surrounding
 * punctuation isn't something this script can assume — matching the literal
 * event token itself, the same identifier the plan names as what gets
 * logged (e.g. "logging `cutover_topology_check_failed {connections}`"), is
 * the one stable thing to grep for regardless of the exact log-line shape
 * whatever eventually logs these events chooses. One line can match more
 * than one event in the (currently impossible, but not assumed-impossible)
 * case of two event names appearing on the same line. */
export function findPagingLogMatches(lines: readonly string[]): AlertMatch[] {
  const matches: AlertMatch[] = [];
  for (const line of lines) {
    for (const event of PAGING_LOG_EVENTS) {
      const pattern = new RegExp(`(?<![\\w-])${escapeRegExp(event)}(?![\\w-])`);
      if (pattern.test(line)) {
        matches.push({ event, detail: line });
      }
    }
  }
  return matches;
}

export interface ReachabilityCheckResult {
  reachable: boolean;
  detail: string;
}

/** Pure classifier — separated from checkReachability's real fetch() call
 * so the "unreachable deployment" alerting decision itself is unit-testable
 * without a real network call. */
export function describeUnreachableAlert(result: ReachabilityCheckResult): AlertMatch | null {
  if (result.reachable) {
    return null;
  }
  return { event: "deployment_unreachable", detail: result.detail };
}

/** Real HTTP reachability check against this deployment's own `/health`
 * route. `fetchImpl` is injectable so tests can simulate an unreachable
 * deployment (a rejected fetch, e.g. ECONNREFUSED against a dead container)
 * without a real network call — the default is the real global fetch. */
export async function checkReachability(
  url: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<ReachabilityCheckResult> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      return { reachable: false, detail: `${url} responded with HTTP ${response.status}` };
    }
    return { reachable: true, detail: `${url} responded with HTTP ${response.status}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { reachable: false, detail: `${url} unreachable: ${message}` };
  }
}

/** Real log-source read: `docker compose logs` against this deployment's
 * own `server` service (see this file's header comment for why this, and
 * not journalctl, is the real centralized log destination). Isolated into
 * its own function (rather than inlined in main()) so main()'s control flow
 * — "gather lines, then scan them" — stays the only untested part; the
 * scanning logic above is what actually needs unit coverage
 * (docs/rules/rule-testing.md rule 1). */
function readRecentServerLogLines(options: {
  composeProject: string;
  composeService: string;
  installDir: string;
  windowMinutes: number;
}): string[] {
  const stdout = execFileSync(
    "docker",
    [
      "compose",
      "--project-name",
      options.composeProject,
      "logs",
      "--no-color",
      "--since",
      `${options.windowMinutes}m`,
      options.composeService,
    ],
    { cwd: options.installDir, encoding: "utf8" },
  );
  return stdout.split("\n");
}

async function main(): Promise<void> {
  const composeProject = process.env.MANAGED_ALERT_COMPOSE_PROJECT ?? "knowhow";
  const composeService = process.env.MANAGED_ALERT_COMPOSE_SERVICE ?? "server";
  const installDir = process.env.MANAGED_ALERT_INSTALL_DIR ?? "/opt/knowhow";
  const windowMinutes = Number(process.env.MANAGED_ALERT_LOG_WINDOW_MINUTES ?? "10");
  const healthUrl = process.env.MANAGED_ALERT_HEALTH_URL ?? "http://127.0.0.1:3630/health";
  const healthTimeoutMs = Number(process.env.MANAGED_ALERT_HEALTH_TIMEOUT_MS ?? "10000");

  const alerts: AlertMatch[] = [];

  try {
    const lines = readRecentServerLogLines({ composeProject, composeService, installDir, windowMinutes });
    alerts.push(...findPagingLogMatches(lines));
  } catch (error) {
    // Being unable to read the log source at all is itself notify-worthy —
    // a cron that silently "passes" because it couldn't even check is worse
    // than one that pages on a broken check (same "fail loud, don't assume
    // success" posture the cutover script itself uses throughout Phase 4).
    const message = error instanceof Error ? error.message : String(error);
    alerts.push({ event: "log_source_unreadable", detail: message });
  }

  const reachability = await checkReachability(healthUrl, healthTimeoutMs);
  const unreachableAlert = describeUnreachableAlert(reachability);
  if (unreachableAlert) {
    alerts.push(unreachableAlert);
  }

  if (alerts.length > 0) {
    for (const alert of alerts) {
      console.error(`ALERT ${alert.event}: ${alert.detail}`);
    }
    console.error(`managed-alert-check: ${alerts.length} notify-worthy finding(s).`);
    process.exitCode = 1;
    return;
  }

  console.log("managed-alert-check: OK — no paging events found, deployment reachable.");
}

// Guards the auto-invoke below so a test can import this module's named
// exports without triggering a real `docker compose logs`/fetch call at
// import time — same pattern tools/migrate-oidc-to-tier1-sso.ts already uses
// for the identical reason.
const isEntryPoint = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isEntryPoint) {
  try {
    await main();
  } catch (error) {
    console.error("managed-alert-check: unexpected failure", error);
    process.exitCode = 1;
  }
}
