// lexlegis law (stateful property test), DATABASE-BACKED: AUTHORIZATION of the sourced-rules management routes (docs/plans/plan-conventions-sourced-rules.md R19-R20,
// "Laws"), through the REAL accounts HTTP server (node:http, real fetch), the real Login/ResolveSession over the real Postgres session and user stores, the real
// accounts wrappers (CASL), the real ConventionRuleAdminService and the real PgConventionRuleStore. Faked: the password hasher, the clock and the republish.
// Three tenants (holding 4, 3 and 2 of the same rule ids, so a list of the wrong tenant shows; the third NOT on the CONVENTIONS_TENANT_IDS allowlist) share the same rule ids. Whatever the actor (admin, member, outsider admin, anonymous,
// garbage cookie, revoked session, a role changed mid-run), the route (list, the five decisions, bulk-approve), the flag (route group wired or not), the body's
// declared content type (json or the "simple request" types a cross-site form can send), a CSRF header (absent/matching/mismatched) and a body that tries to name
// another tenant or user:
//   1. flag off: every request is 404, nothing changes;
//   2. no valid session: 401, nothing changes; a valid member: 403 on a well-formed request; nothing changes;
//   3. a body that is not declared JSON is never accepted (415 or an earlier refusal), nothing changes;
//   4. only a valid admin session with a JSON body succeeds; it only ever changes rows of ITS OWN tenant, stamped with ITS OWN user id (never the body's);
//   5. the list is the actor's own tenant's rows (empty outside the allowlist), with the raw quote byte-for-byte; error bodies never carry a quote;
//   6. no request yields a 5xx.
// FINDING (reported, not asserted): these routes do not require the double-submit CSRF header (only /login and /logout do); the defence is SameSite=Lax + the JSON
// content-type gate (3), so the CSRF header is generated as noise and the law asserts it makes no difference.
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { it } from "vitest";

import { BulkApproveAccountConventionRules, DecideAccountConventionRule, ListAccountConventionRules } from "../../packages/accounts/src/app/convention-rules.ts";
import { ResolveSession } from "../../packages/accounts/src/app/resolve-session.ts";
import { createAccountsServer } from "../../packages/accounts/src/adapters/http/accounts-http-server.ts";
import { PgConventionRuleStore } from "../../packages/conventions/src/adapters/postgres/pg-convention-rule-store.ts";
import { ConventionRuleAdminService } from "../../packages/conventions/src/app/convention-rule-admin.ts";
import type { RuleUnit } from "../../packages/conventions/src/domain/dtos.ts";
import { unit } from "../../packages/conventions/src/domain/rules/rule-fixtures.ts";
import { RULE_DECISIONS } from "../../packages/conventions/src/domain/rules/transitions.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureSchemas, testDatabaseGate } from "./db-support.ts";
import { FakeIdp, muteSsoAuditLog, openSso, type Sso } from "./sso-support.ts";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../packages/conventions/src/adapters/postgres/migrations");
const PROFILE = "conventions:acme/app:main";
const RAW = 'Never call `eval(x)` with <b>html</b> & [a](http://x.example) "quoted" \\n';
const POOL: RuleUnit[] = [
  unit({ text: RAW, path: "docs/rules/a.md" }),
  unit({ text: "Always run the full test suite before opening a pull request.", path: "docs/rules/a.md" }),
  unit({ text: "strict: true", path: "tsconfig.json", sourceClass: "tsconfig", unitKind: "setting", modal: null, enforcement: "enforced" }),
  unit({ text: "noImplicitAny: true", path: "tsconfig.json", sourceClass: "tsconfig", unitKind: "setting", modal: null, enforcement: "enforced" }),
];
const NOW = "2026-12-20T00:00:00.000Z";
const ROUTES = ["list", ...RULE_DECISIONS, "bulk", "bulkProse"] as const;
type Route = (typeof ROUTES)[number];
// A cross-site "simple" request may carry any parameter after text/plain, and a lookalike essence: a gate that merely CONTAINS application/json would pass them.
// application/json is listed three times: the success path (an admin, a JSON body) is where stamping and tenant scoping are checked, so it must be reached often.
const CTS = ["application/json", "application/json", "application/json", "application/json; charset=utf-8", "text/plain", "text/plain; x=application/json", "application/jsonp", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", ""] as const;
const STATUSES = ["pending", "approved", "rejected", "suspended", "stale"];
const UNEXERCISED = ["registerAccount","login","logout","resolveSession","inviteMember","acceptInvitation","listMembers","changeRole","removeMember","revokeInvitation","requestPasswordReset","resetPassword","issueAccountApiKey","listAccountApiKeys","revokeAccountApiKey","registerAccountOAuthClient","listAccountOAuthClients","revokeAccountOAuthClient","createAccountWebhookContainer","updateAccountWebhookContainer","disableAccountWebhookContainer","issueAccountWebhookToken","listAccountWebhookTokens","revokeAccountWebhookToken","getAccountWebhookContainerHealth","listConflicts","dismissConflict","revertResolution","getConnectorHealth","getWebhookHealth","getEnrichmentLayerConfig","updateEnrichmentLayerConfig","getConfluencePageReport","retryAccountConnectorSync","clearAccountConnectorQuarantine","redeliverAccountParkedEvents","getLlmUsageSummary","getLlmTotalCost","listLlmUsageEntries"];

interface Actor { tenant: number; email: string; userId: string; token: string; role: "admin" | "member"; revoked: boolean }

class ConventionRulesAuthorizationLaw extends Law {
  s!: Sso;
  store!: PgConventionRuleStore;
  tenants: string[] = [];
  actors: Actor[] = [];
  servers: { on: URL; off: URL; close: () => Promise<void> } | undefined;
  unmute?: () => void;
  problems: string[] = [];

  override async beforeRun() {
    this.unmute = muteSsoAuditLog();
    this.s = await openSso(new FakeIdp().client);
    const pool = this.s.pool;
    await ensureSchemas(pool);
    if ((await pool.query("SELECT to_regclass('public.convention_run') IS NULL AS m")).rows[0].m) await pool.query(readFileSync(path.join(MIGRATIONS, "0001_create_convention_run.sql"), "utf-8"));
    await pool.query(readFileSync(path.join(MIGRATIONS, "0002_convention_run_generation_state.sql"), "utf-8"));
    if ((await pool.query("SELECT to_regclass('public.convention_rule') IS NULL AS m")).rows[0].m) await pool.query(readFileSync(path.join(MIGRATIONS, "0003_create_convention_rule.sql"), "utf-8"));
    this.problems = [];
    this.tenants = [];
    this.actors = [];
    this.store = new PgConventionRuleStore({ pools: { default: pool } as never, tenantResolver: new PgTenantResolver(pool) });
    const tag = randomUUID();
    const specs: [number, "admin" | "member"][] = [[0, "admin"], [0, "member"], [1, "admin"], [2, "admin"]];
    for (let t = 0; t < 3; t++) {
      const id = await this.s.tenant(`rules-authz-${t}`);
      this.tenants.push(id);
      await this.store.sync(id, PROFILE, POOL.slice(0, POOL.length - t), { nowIso: NOW, complete: true, sourceHashes: {} });
    }
    for (const [i, [t, role]] of specs.entries()) {
      const email = `u${i}@co${t}-${tag}.test`;
      const u = await this.s.users.insert({ tenantId: this.tenants[t]!, email, passwordHash: "h:correct-horse", role });
      this.actors.push({ tenant: t, email, userId: u.id, token: await this.login(email), role, revoked: false });
    }
    // The wired tenants are 0 and 1; tenant 2 is the outsider.
    const admin = new ConventionRuleAdminService({ rules: this.store, republish: { execute: async () => "published" as const }, tenantIds: [this.tenants[0]!, this.tenants[1]!], log: { event: () => undefined }, now: () => new Date(NOW) });
    const auditLog = () => undefined;
    const base = Object.fromEntries(UNEXERCISED.map((n) => [n, { execute: async () => { throw new Error(`not exercised: ${n}`); } }]));
    const deps = (wired: boolean) =>
      ({
        ...base,
        exportLlmUsageCsv: { execute: async function* () { throw new Error("not exercised"); } },
        resolveSession: new ResolveSession({ sessionStore: this.s.sessionStore, clock: this.s.clock }),
        publicSignupEnabled: true,
        getInstallStatus: { execute: async () => ({ claimed: false }) },
        sessionTtlMs: 3_600_000,
        trustedProxyHops: 1,
        ...(wired
          ? { conventionRules: { listAccountConventionRules: new ListAccountConventionRules({ admin }), decideAccountConventionRule: new DecideAccountConventionRule({ admin, auditLog }), bulkApproveAccountConventionRules: new BulkApproveAccountConventionRules({ admin, auditLog }) } }
          : {}),
      }) as never;
    const on = createAccountsServer(deps(true));
    const off = createAccountsServer(deps(false));
    for (const x of [on, off]) await new Promise<void>((resolve) => x.server.listen(0, "127.0.0.1", resolve));
    const url = (x: typeof on) => new URL(`http://127.0.0.1:${(x.server.address() as AddressInfo).port}/`);
    this.servers = { on: url(on), off: url(off), close: async () => { await on.close(); await off.close(); } };
  }
  override async afterRun() {
    await this.servers?.close();
    await this.s?.tx.rollback();
    this.unmute?.();
  }
  given() {}
  override runs() { return 200; }
  override maxActions() { return 25; }

  private async login(email: string): Promise<string> {
    const res = await this.s.login.execute({ email, password: "correct-horse" });
    if (!res.ok) throw new Error("law setup: login failed");
    return res.token;
  }

  private async rows(): Promise<Map<string, string[]>> {
    const { rows } = await this.s.pool.query("SELECT * FROM convention_rule WHERE tenant_id = ANY($1::uuid[])", [this.tenants]);
    const by = new Map<string, string[]>(this.tenants.map((t) => [t, []]));
    for (const r of rows) by.get(r.tenant_id)!.push(JSON.stringify([r.rule_id, r.status, r.decided_by, r.decided_at === null ? null : new Date(r.decided_at).toISOString()]));
    return new Map([...by].map(([k, v]) => [k, v.sort()]));
  }

  actions() {
    return [
      action(
        "request",
        { actor: Gen.int(0, 6), route: Gen.choice([...ROUTES]), flag: Gen.bool(), ct: Gen.choice([...CTS]), csrf: Gen.choice(["none", "match", "mismatch"]), i: Gen.int(0, POOL.length - 1), expected: Gen.choice(["pending", "pending", "approved", ...STATUSES]), inject: Gen.bool() },
        async ({ actor, route, flag, ct, csrf, i, expected, inject }) => {
          // 0..3 real sessions, 4 anonymous (no cookie), 5 a garbage cookie, 6 an empty cookie value.
          const a = actor < this.actors.length ? this.actors[actor]! : undefined;
          const token = a ? a.token : actor === 5 ? randomUUID() : actor === 6 ? "" : undefined;
          const valid = a !== undefined && !a.revoked;
          const own = a?.tenant;
          const before = await this.rows();
          const headers: Record<string, string> = {};
          const cookies: string[] = [];
          if (token !== undefined) cookies.push(`knowhow_session=${token}`);
          if (csrf !== "none") cookies.push("knowhow_csrf=tok");
          if (cookies.length) headers.cookie = cookies.join("; ");
          if (csrf !== "none") headers["x-csrf-token"] = csrf === "match" ? "tok" : "other";
          if (ct !== "") headers["content-type"] = ct;
          const other = this.tenants[(own ?? 0) === 0 ? 1 : 0]!;
          const evil = inject ? { tenantId: other, userId: "intruder", actingUserId: "intruder", actingRole: "admin" } : {};
          const rule = POOL[i]!.ruleId;
          const base = flag ? this.servers!.on : this.servers!.off;
          let method = "POST";
          let url = "";
          let body: string | undefined;
          if (route === "list") { method = "GET"; url = `api/accounts/convention-rules?profileId=${encodeURIComponent(PROFILE)}${inject ? `&tenantId=${other}` : ""}`; }
          else if (route === "bulk" || route === "bulkProse") { url = "api/accounts/convention-rules/bulk-approve"; body = JSON.stringify({ profileId: PROFILE, sourceClass: route === "bulk" ? "tsconfig" : "contributor-doc", ...evil }); }
          else { url = `api/accounts/convention-rules/${rule}/decision`; body = JSON.stringify({ profileId: PROFILE, decision: route, expectedStatus: expected, ...evil }); }
          const res = await fetch(new URL(url, base), { method, headers, body });
          const text = await res.text();
          const after = await this.rows();
          const who = `${route} by ${a ? `${a.role}@t${a.tenant}${a.revoked ? " (revoked)" : ""}` : actor === 4 ? "anonymous" : "garbage cookie"} flag=${flag} ct="${ct}" -> ${res.status}`;
          const changed = (t: number) => JSON.stringify(before.get(this.tenants[t]!)) !== JSON.stringify(after.get(this.tenants[t]!));
          const anyChange = [0, 1, 2].some(changed);
          const ok2xx = res.status >= 200 && res.status < 300;
          const isJson = /^application\/json\s*(;|$)/i.test(ct);
          if (res.status >= 500) this.problems.push(`${who}: server error`);
          if (text.includes("eval(")) {
            if (!(valid && a!.role === "admin" && flag && ok2xx)) this.problems.push(`${who}: the response carried quote text outside a successful admin response`);
          }
          if (!flag) {
            if (res.status !== 404) this.problems.push(`${who}: flag off must be 404`);
            if (anyChange) this.problems.push(`${who}: flag off changed rows`);
            return;
          }
          if (!valid) {
            if (res.status !== 401) this.problems.push(`${who}: no valid session must be 401`);
            if (anyChange) this.problems.push(`${who}: unauthenticated request changed rows`);
            return;
          }
          if (route !== "list" && !isJson) {
            if (ok2xx) this.problems.push(`${who}: a body not declared JSON was accepted`);
            if (anyChange) this.problems.push(`${who}: a non-JSON request changed rows`);
            return;
          }
          if (a!.role === "member") {
            if (res.status !== 403) this.problems.push(`${who}: a member must be 403`);
            if (anyChange) this.problems.push(`${who}: a member changed rows`);
            return;
          }
          // A valid admin with a well-formed request.
          for (let t = 0; t < 3; t++) if (t !== own && changed(t)) this.problems.push(`${who}: changed rows of tenant ${t}`);
          const allowed = own !== 2;
          if (route === "list") {
            if (res.status !== 200) { this.problems.push(`${who}: an admin list must be 200`); return; }
            const rules = JSON.parse(text).rules as { text: string; ruleId: string }[];
            if (rules.length !== (allowed ? POOL.length - own! : 0)) this.problems.push(`${who}: list returned ${rules.length} rules`);
            if (allowed && rules.find((r) => r.ruleId === POOL[0]!.ruleId)?.text !== RAW) this.problems.push(`${who}: the raw quote was not returned unmodified`);
            return;
          }
          if (!allowed) {
            if (res.status !== 403) this.problems.push(`${who}: outside the allowlist must be 403`);
            if (anyChange) this.problems.push(`${who}: a non-allowlisted tenant changed rows`);
            return;
          }
          if (route === "bulkProse") {
            if (res.status !== 400 || anyChange) this.problems.push(`${who}: a prose class must be refused with 400 and no change`);
            return;
          }
          if (![200, 404, 409].includes(res.status)) this.problems.push(`${who}: unexpected status for a well-formed admin request`);
          if (!ok2xx && anyChange) this.problems.push(`${who}: a refused request changed rows`);
          // Every row this request wrote carries the SESSION's user id, never the body's.
          const prior = new Set(before.get(this.tenants[own!]!));
          for (const r of after.get(this.tenants[own!]!)!) if (!prior.has(r) && !r.includes(`"${a!.userId}"`)) this.problems.push(`${who}: a written row is not stamped with the session's user`);
        },
      ),
      action("changeRole", { actor: Gen.int(0, 3), role: Gen.choice(["admin", "member"]) }, async ({ actor, role }) => {
        const a = this.actors[actor]!;
        await this.s.pool.query("UPDATE accounts.user SET role = $2 WHERE id = $1", [a.userId, role]);
        a.role = role as "admin" | "member";
      }),
      action("revokeSession", { actor: Gen.int(0, 3) }, async ({ actor }) => {
        const a = this.actors[actor]!;
        await this.s.pool.query("UPDATE accounts.session SET revoked_at = now() WHERE user_id = $1", [a.userId]);
        a.revoked = true;
      }),
      action("relogin", { actor: Gen.int(0, 3) }, async ({ actor }) => {
        const a = this.actors[actor]!;
        a.token = await this.login(a.email);
        a.revoked = false;
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
  }
}

const gate = testDatabaseGate();
if (gate.ok) lawTest(() => new ConventionRulesAuthorizationLaw());
else it.skip(`conventions rules authorization law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
