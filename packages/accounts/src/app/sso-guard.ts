// Host-side fail-closed wrapper for an SSO plugin's ports (architecture rule 12: a port call is a remote call).
// A throwing, rejecting or hanging provider never propagates. Discovery methods degrade to the no-plugin value; the three
// enforcement checks fail CLOSED (an outage must not lift SSO enforcement or let a claimed domain be taken) by throwing a typed
// SsoUnavailableError, so a caller can tell an outage from a real answer and tell the user (503 sso_unavailable), never mint a session.
import { SsoUnavailableError } from "../domain/errors.js";
import type { SsoAdminPort, SsoLoginPort } from "@knowhow/tier1-ports";

export const DEFAULT_SSO_PROVIDER_TIMEOUT_MS = 3000;
// completeLogin, configure and update call the IdP themselves (token exchange, discovery), so they get a longer budget.
export const SSO_IDP_CALL_TIMEOUT_MS = 12000;

export interface SsoGuardOptions {
  timeoutMs?: number;
  idpTimeoutMs?: number;
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

export function guardSso(sso: { login: SsoLoginPort; admin: SsoAdminPort }, options: SsoGuardOptions = {}): { login: SsoLoginPort; admin: SsoAdminPort } {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SSO_PROVIDER_TIMEOUT_MS;
  const idpTimeoutMs = options.idpTimeoutMs ?? SSO_IDP_CALL_TIMEOUT_MS;
  const warn = options.warn ?? ((message, fields) => console.warn(message, fields));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const guarded = <F extends (...args: any[]) => Promise<any>>(method: string, call: F, fallback: Awaited<ReturnType<F>> | (() => Error), budgetMs = timeoutMs): F =>
    (async (...args: Parameters<F>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${budgetMs}ms`)), budgetMs);
        });
        // Promise.resolve().then also catches a synchronous throw from the provider.
        return await Promise.race([Promise.resolve().then(() => call(...args)), timeout]);
      } catch (error) {
        warn("accounts: sso provider call failed", { method, error: error instanceof Error ? error.message : String(error) });
        // An Error-factory fallback is thrown (a fresh error per failure, so its stack is the failing call's), so a caller can tell an outage from a real answer.
        if (typeof fallback === "function") {
          throw (fallback as () => Error)();
        }
        return fallback;
      } finally {
        clearTimeout(timer);
      }
    }) as F;

  const { login: l, admin: a } = sso;
  const unavailable = { ok: false, reason: "unavailable" } as const;
  return {
    login: {
      resolveLoginMethod: guarded("resolveLoginMethod", l.resolveLoginMethod.bind(l), { method: "password" }),
      completeLogin: guarded("completeLogin", l.completeLogin.bind(l), { ok: false, reason: "idp_unavailable" }, idpTimeoutMs),
      linkIdentity: guarded("linkIdentity", l.linkIdentity.bind(l), unavailable),
      abandonLogin: guarded("abandonLogin", l.abandonLogin.bind(l), unavailable),
      isSsoEnforced: guarded("isSsoEnforced", l.isSsoEnforced.bind(l), () => new SsoUnavailableError()),
      isSsoConfigured: guarded("isSsoConfigured", l.isSsoConfigured.bind(l), () => new SsoUnavailableError()),
      isDomainClaimedByOtherTenant: guarded("isDomainClaimedByOtherTenant", l.isDomainClaimedByOtherTenant.bind(l), () => new SsoUnavailableError()),
    },
    admin: {
      configure: guarded("configure", a.configure.bind(a), unavailable, idpTimeoutMs),
      update: guarded("update", a.update.bind(a), unavailable, idpTimeoutMs),
      getConfig: guarded("getConfig", a.getConfig.bind(a), unavailable),
      disable: guarded("disable", a.disable.bind(a), unavailable),
    },
  };
}
