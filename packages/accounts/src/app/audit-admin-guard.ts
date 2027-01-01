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
export interface GuardedAuditAdmin extends AuditAdminPort {
  exportList: AuditAdminPort["list"];
}

export interface AuditAdminGuardOptions {
  timeoutMs?: number;
  testTimeoutMs?: number;
  reclaimMs?: number;
  /** `method` is the closed port method name, `outcome` is failed | timeout | saturated | reclaimed. */
  counter?: MetricCounter;
  /** Seconds each call really took, by `method`, recorded when the plugin's own promise settles (a call that overran its budget is recorded at its late settle; one that never settles is not recorded). */
  durationHistogram?: MetricHistogram;
}

type AuditAdminKey = (typeof AUDIT_ADMIN_KEYS)[number];
type Guarded = (...args: unknown[]) => Promise<unknown>;
const unavailable = (): { ok: false; reason: "unavailable" } => ({ ok: false, reason: "unavailable" });

// A broken meter or a throwing log sink must not change an answer.
function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    // swallowed on purpose
  }
}

/** The in-flight accounting of one method: a shared cap and a per-tenant cap. */
function createSlots(maxInFlight: number, maxPerTenant: number): { full: (tenant: string) => boolean; take: (tenant: string) => () => boolean } {
  let inFlight = 0;
  const byTenant = new Map<string, number>();
  return {
    full: (tenant) => inFlight >= maxInFlight || (byTenant.get(tenant) ?? 0) >= maxPerTenant,
    take: (tenant) => {
      inFlight += 1;
      byTenant.set(tenant, (byTenant.get(tenant) ?? 0) + 1);
      // Per-call token: a settle after the reclaim (or a reclaim after the settle) frees nothing a second time and counts nothing.
      let held = true;
      return () => {
        if (!held) return false;
        held = false;
        inFlight -= 1;
        const left = (byTenant.get(tenant) ?? 1) - 1;
        if (left > 0) byTenant.set(tenant, left);
        else byTenant.delete(tenant);
        return true;
      };
    },
  };
}

interface Warns {
  saturated: ReturnType<typeof createWarnWindow>;
  reclaim: ReturnType<typeof createWarnWindow>;
  fail: ReturnType<typeof createWarnWindow>;
}

function guardMethod(name: AuditAdminKey, admin: AuditAdminPort, options: AuditAdminGuardOptions, warns: Warns): Guarded {
  const reclaimMs = options.reclaimMs ?? AUDIT_ADMIN_RECLAIM_MS;
  const exportList = name === "exportList";
  const slots = createSlots(exportList ? AUDIT_EXPORT_LIST_MAX_IN_FLIGHT : AUDIT_ADMIN_MAX_IN_FLIGHT, exportList ? AUDIT_EXPORT_LIST_MAX_IN_FLIGHT_PER_TENANT : AUDIT_ADMIN_MAX_IN_FLIGHT_PER_TENANT);
  const portMethod = exportList ? "list" : name;
  const budget = name === "testSiem" ? (options.testTimeoutMs ?? AUDIT_TEST_BUDGET_MS) : (options.timeoutMs ?? AUDIT_ADMIN_BUDGET_MS);
  const count = (outcome: string): void => {
    quietly(() => {
      options.counter?.add(1, { method: name, outcome });
    });
  };
  // The tenant is named in the line because a metric label cannot carry it. Name only: a message could carry event content.
  const note = (window: ReturnType<typeof createWarnWindow>, key: string, tenantId: string, outcome: string, extra: Record<string, unknown> = {}): void => {
    const suppressed = window.admit(key);
    // eslint-disable-next-line no-console
    if (suppressed !== undefined) console.warn("accounts: audit admin call failed", { method: name, tenantId, outcome, ...extra, suppressed });
  };
  const refuse = (tenant: string): ReturnType<typeof unavailable> => {
    count("saturated");
    note(warns.saturated, name, tenant, "saturated");
    return unavailable();
  };
  const fail = (tenant: string, error: unknown): ReturnType<typeof unavailable> => {
    const outcome = error instanceof BudgetExceeded ? "timeout" : "failed";
    count(outcome);
    // One line per method and outcome per window, like the other outcomes.
    note(warns.fail, `${name}:${outcome}`, tenant, outcome, { error: error instanceof Error ? error.name : "unknown" });
    return unavailable();
  };
  return async (...args) => {
    const tenant = tenantOf(args[0]);
    if (slots.full(tenant)) return refuse(tenant);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new BudgetExceeded());
        }, budget);
        timer.unref();
      });
      // Read by name off the port: the method name is one of the closed `AUDIT_ADMIN_METHODS`.
      const method = Reflect.get(admin, portMethod) as Guarded;
      // The slot is held until the plugin's own promise settles, not until the budget runs out.
      const release = slots.take(tenant);
      const reclaim = setTimeout(() => {
        if (!release()) return;
        count("reclaimed");
        note(warns.reclaim, name, tenant, "reclaimed");
      }, reclaimMs);
      reclaim.unref();
      const call = Promise.resolve().then(() => method.apply(admin, args));
      const startedAt = Date.now();
      const settle = (): void => {
        quietly(() => options.durationHistogram?.record(Math.max(0, Date.now() - startedAt) / 1000, { method: name }));
        clearTimeout(reclaim);
        release();
      };
      call.then(settle, settle);
      return await Promise.race([call, timeout]);
    } catch (error) {
      return fail(tenant, error);
    } finally {
      clearTimeout(timer);
    }
  };
}

export function guardAuditAdmin(admin: AuditAdminPort, options: AuditAdminGuardOptions = {}): GuardedAuditAdmin {
  quietly(() => {
    for (const name of AUDIT_ADMIN_KEYS) for (const outcome of AUDIT_ADMIN_OUTCOMES) options.counter?.add(0, { method: name, outcome });
  });
  // A saturated method answers every call at once, so under a hung plugin it would log once per request: one line per method per window, with the count held back.
  const warns: Warns = { saturated: createWarnWindow(), reclaim: createWarnWindow(), fail: createWarnWindow() };
  return Object.fromEntries(AUDIT_ADMIN_KEYS.map((name) => [name, guardMethod(name, admin, options, warns)])) as unknown as GuardedAuditAdmin;
}

// Every port method takes the tenant id itself or an object carrying it.
function tenantOf(first: unknown): string {
  if (typeof first === "string") return first;
  const t = (first as { tenantId?: unknown } | null)?.tenantId;
  return typeof t === "string" ? t : "unknown";
}
