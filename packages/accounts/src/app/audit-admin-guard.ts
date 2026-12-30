// Host-side fail-closed wrapper for the plugin's audit management port (architecture rule 12: a port call is a remote call).
// A throwing, rejecting or hanging call answers `{ ok: false, reason: "unavailable" }`, which the routes map to 503 `audit_unavailable`.
import type { AuditAdminPort } from "@knowhow/tier1-ports";

export const AUDIT_ADMIN_BUDGET_MS = 5000;
// testSiem makes the plugin call the tenant's own endpoint, so it gets a longer budget.
export const AUDIT_TEST_BUDGET_MS = 8000;

const METHODS = ["list", "getSiem", "putSiem", "deleteSiem", "testSiem", "getRetention", "putRetention", "status"] as const;

export function guardAuditAdmin(admin: AuditAdminPort, options: { timeoutMs?: number; testTimeoutMs?: number } = {}): AuditAdminPort {
  const guarded = {} as Record<string, unknown>;
  for (const name of METHODS) {
    const budget = name === "testSiem" ? (options.testTimeoutMs ?? AUDIT_TEST_BUDGET_MS) : (options.timeoutMs ?? AUDIT_ADMIN_BUDGET_MS);
    guarded[name] = async (...args: unknown[]): Promise<unknown> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error("timeout"));
          }, budget);
        });
        const method = admin[name] as (...a: unknown[]) => Promise<unknown>;
        return await Promise.race([Promise.resolve().then(() => method.apply(admin, args)), timeout]);
      } catch (error) {
        // eslint-disable-next-line no-console
        console.warn("accounts: audit admin call failed", { method: name, error: error instanceof Error ? error.name : "unknown" });
        return { ok: false, reason: "unavailable" };
      } finally {
        clearTimeout(timer);
      }
    };
  }
  return guarded as unknown as AuditAdminPort;
}
