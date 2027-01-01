// Host-side fail-closed wrapper for the plugin's audit management port (architecture rule 12: a port call is a remote call).
// A throwing, rejecting or hanging call answers `{ ok: false, reason: "unavailable" }`, which the routes map to 503 `audit_unavailable`.
import type { AuditAdminPort } from "@knowhow/tier1-ports";

import type { MetricCounter, MetricHistogram } from "../domain/authentication-method.js";
import { createWarnWindow } from "./warn-window.js";

export const AUDIT_ADMIN_BUDGET_MS = 5000;
// testSiem makes the plugin call the tenant's own endpoint, so it gets a longer budget.
export const AUDIT_TEST_BUDGET_MS = 8000;

/**
 * At most this many calls of one port method may be running at once. A call that overran its budget still holds its slot until the plugin's own promise
 * settles, so a plugin that hangs cannot pile up abandoned calls; above the cap a call is answered `unavailable` at once and counted `saturated`.
 * Per method, so a hung `list` cannot starve `status`. A call that never settles gives its slot back after `AUDIT_ADMIN_RECLAIM_MS`.
 */
export const AUDIT_ADMIN_MAX_IN_FLIGHT = 8;
/**
 * Within that cap, at most this many calls of one method may be running for one tenant, so one tenant's slow reads cannot fill the method for every other tenant.
 * Above it the call is answered `unavailable` and counted `saturated` at once, without calling the plugin and without taking a shared slot. Must stay below `AUDIT_ADMIN_MAX_IN_FLIGHT`.
 * A call with no resolvable tenant id counts against the shared key `unknown`.
 */
export const AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT = 2;
/** Ten admin budgets: a call still unsettled by then is given up on (its slot is reclaimed and counted `reclaimed`); the host cannot cancel it. One ceiling for every method. */
export const AUDIT_ADMIN_RECLAIM_FACTOR = 10;
export const AUDIT_ADMIN_RECLAIM_MS = AUDIT_ADMIN_RECLAIM_FACTOR * AUDIT_ADMIN_BUDGET_MS;
/** The closed `outcome` set of the admin counter. */
export const AUDIT_ADMIN_OUTCOMES = ["failed", "timeout", "saturated", "reclaimed"] as const;

/** Private to this file: only the guard's own timer makes one, so a plugin that rejects `Error("timeout")` is still `failed`. */
class BudgetExceeded extends Error {}

/** The plugin port's methods (what the loader checks for). */
export const AUDIT_ADMIN_METHODS = ["list", "getSiem", "putSiem", "deleteSiem", "testSiem", "getRetention", "putRetention", "status"] as const;
/**
 * The guard's own keys, and the closed `method` label set of the admin metrics: the port methods plus `exportList`, the export's page fetches. `exportList` calls the plugin's `list`
 * but has its own caps, so two reads from one tenant cannot make an export's next page refuse (killing the export midstream) and an export cannot starve ordinary reads.
 */
export const AUDIT_ADMIN_KEYS = [...AUDIT_ADMIN_METHODS, "exportList"] as const;
/** `exportList` caps: one page fetch per tenant at a time, and a global cap of its own. A refused page fetch ends that export as `failed_midstream` (no retry), and shows as `exportList` + `saturated`, not as a plugin fault. */
export const AUDIT_EXPORT_LIST_MAX_IN_FLIGHT = 4;
export const AUDIT_EXPORT_LIST_MAX_IN_FLIGHT_PER_TENANT = 1;
/** What `guardAuditAdmin` returns: the port, plus the export's own page fetch. */
export type GuardedAuditAdmin = AuditAdminPort & { exportList: AuditAdminPort["list"] };

export function guardAuditAdmin(admin: AuditAdminPort, options: { timeoutMs?: number; testTimeoutMs?: number; reclaimMs?: number; /** `method` is the closed port method name, `outcome` is failed | timeout | saturated | reclaimed. */ counter?: MetricCounter; /** Seconds each call really took, by `method`, recorded when the plugin's own promise settles (a call that overran its budget is recorded at its late settle; one that never settles is not recorded). */ durationHistogram?: MetricHistogram } = {}): GuardedAuditAdmin {
  const guarded = {} as Record<string, unknown>;
  try {
    for (const name of AUDIT_ADMIN_KEYS) for (const outcome of AUDIT_ADMIN_OUTCOMES) options.counter?.add(0, { method: name, outcome });
  } catch {
    // A broken meter must not stop the host starting.
  }
  // A saturated method answers every call at once, so under a hung plugin it would log once per request: one line per method per window, with the count held back.
  const saturatedWarn = createWarnWindow();
  const reclaimWarn = createWarnWindow();
  const failWarn = createWarnWindow();
  const reclaimMs = options.reclaimMs ?? AUDIT_ADMIN_RECLAIM_MS;
  for (const name of AUDIT_ADMIN_KEYS) {
    const maxInFlight = name === "exportList" ? AUDIT_EXPORT_LIST_MAX_IN_FLIGHT : AUDIT_ADMIN_MAX_IN_FLIGHT;
    const maxPerTenant = name === "exportList" ? AUDIT_EXPORT_LIST_MAX_IN_FLIGHT_PER_TENANT : AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT;
    const portMethod = name === "exportList" ? "list" : name;
    const budget = name === "testSiem" ? (options.testTimeoutMs ?? AUDIT_TEST_BUDGET_MS) : (options.timeoutMs ?? AUDIT_ADMIN_BUDGET_MS);
    let inFlight = 0;
    const byTenant = new Map<string, number>();
    guarded[name] = async (...args: unknown[]): Promise<unknown> => {
      const tenant = tenantOf(args[0]);
      if (inFlight >= maxInFlight || (byTenant.get(tenant) ?? 0) >= maxPerTenant) {
        try {
          options.counter?.add(1, { method: name, outcome: "saturated" });
        } catch {
          // a broken meter must not change the answer
        }
        const suppressed = saturatedWarn.admit(name);
        // eslint-disable-next-line no-console
        if (suppressed !== undefined) console.warn("accounts: audit admin call failed", { method: name, tenantId: tenant, outcome: "saturated", suppressed });
        return { ok: false, reason: "unavailable" };
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new BudgetExceeded());
          }, budget);
          timer.unref();
        });
        const method = admin[portMethod] as (...a: unknown[]) => Promise<unknown>;
        // The slot is held until the plugin's own promise settles, not until the budget runs out.
        inFlight += 1;
        byTenant.set(tenant, (byTenant.get(tenant) ?? 0) + 1);
        // Per-call token: a settle after the reclaim (or a reclaim after the settle) frees nothing a second time and counts nothing.
        let held = true;
        const release = (): boolean => {
          if (!held) return false;
          held = false;
          inFlight -= 1;
          const left = (byTenant.get(tenant) ?? 1) - 1;
          if (left > 0) byTenant.set(tenant, left);
          else byTenant.delete(tenant);
          return true;
        };
        const reclaim = setTimeout(() => {
          if (!release()) return;
          try {
            options.counter?.add(1, { method: name, outcome: "reclaimed" });
          } catch {
            // a broken meter must not change anything
          }
          const suppressed = reclaimWarn.admit(name);
          // eslint-disable-next-line no-console
          if (suppressed !== undefined) console.warn("accounts: audit admin call failed", { method: name, tenantId: tenant, outcome: "reclaimed", suppressed });
        }, reclaimMs);
        reclaim.unref();
        const call = Promise.resolve().then(() => method.apply(admin, args));
        const startedAt = Date.now();
        const settle = (): void => {
          try {
            options.durationHistogram?.record(Math.max(0, Date.now() - startedAt) / 1000, { method: name });
          } catch {
            // a broken meter must not change anything
          }
          clearTimeout(reclaim);
          release();
        };
        call.then(settle, settle);
        return await Promise.race([call, timeout]);
      } catch (error) {
        const timedOut = error instanceof BudgetExceeded;
        try {
          options.counter?.add(1, { method: name, outcome: timedOut ? "timeout" : "failed" });
        } catch {
          // a broken meter must not change the answer
        }
        // The tenant is named here because a metric label cannot carry it. Name only: a message could carry event content. One line per method and outcome per window, like the other outcomes.
        const outcome = timedOut ? "timeout" : "failed";
        const suppressed = failWarn.admit(`${name}:${outcome}`);
        // eslint-disable-next-line no-console
        if (suppressed !== undefined) console.warn("accounts: audit admin call failed", { method: name, tenantId: tenant, outcome, error: error instanceof Error ? error.name : "unknown", suppressed });
        return { ok: false, reason: "unavailable" };
      } finally {
        clearTimeout(timer);
      }
    };
  }
  return guarded as unknown as GuardedAuditAdmin;
}

// Every port method takes the tenant id itself or an object carrying it.
function tenantOf(first: unknown): string {
  if (typeof first === "string") return first;
  const t = (first as { tenantId?: unknown } | null)?.tenantId;
  return typeof t === "string" ? t : "unknown";
}
