// Host-side fail-closed wrapper for an SSO plugin's ports (architecture rule 12: a port call is a remote call).
// A throwing, rejecting or hanging provider never propagates. Discovery methods degrade to the no-plugin value; the three
// enforcement checks fail CLOSED (an outage must not lift SSO enforcement or let a claimed domain be taken) by throwing a typed
// SsoUnavailableError, so a caller can tell an outage from a real answer and tell the user (503 sso_unavailable), never mint a session.
import { SsoUnavailableError } from "../domain/errors.js";
import type { SsoAdminPort, SsoLoginPort } from "@knowhow/tier1-ports";

import type { MetricCounter } from "../domain/authentication-method.js";

/** Structural twin of MetricCounter for histograms (domain/ cannot import the OTel SDK). */
export interface MetricHistogram {
  // eslint-disable-next-line no-unused-vars -- parameter names in a type signature
  record(value: number, attributes?: Record<string, string>): void;
}

export const DEFAULT_SSO_PROVIDER_TIMEOUT_MS = 3000;
// completeLogin, configure and update call the IdP themselves (token exchange, discovery), so they get a longer budget.
export const SSO_IDP_CALL_TIMEOUT_MS = 12000;

export interface SsoGuardOptions {
  timeoutMs?: number;
  idpTimeoutMs?: number;
  // eslint-disable-next-line no-unused-vars -- parameter names in a type signature
  warn?: (message: string, fields: Record<string, unknown>) => void;
  /** `method` is a fixed port-method name and `outcome` is ok|error|timeout: both bounded, no tenant label. */
  metrics?: { calls?: MetricCounter; duration?: MetricHistogram };
}

/** Maps an SSO outage (SsoUnavailableError) to `true`, i.e. fail closed; any other error propagates. */
export function failClosedOnOutage(check: Promise<boolean>): Promise<boolean> {
  return check.catch((error: unknown) => {
    if (error instanceof SsoUnavailableError) {
      return true;
    }
    throw error;
  });
}

class GuardTimeout extends Error {}

function createGuard(options: SsoGuardOptions) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SSO_PROVIDER_TIMEOUT_MS;
  const warn =
    options.warn ??
    ((message, fields) => {
      console.warn(message, fields);
    });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any, no-unused-vars -- `args` is a type-signature name
  const guarded = <F extends (...args: any[]) => Promise<any>>(method: string, call: F, fallback: Awaited<ReturnType<F>> | (() => Error), budgetMs = timeoutMs): F =>
    (async (...args: Parameters<F>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const startedAt = performance.now();
      let outcome = "ok";
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new GuardTimeout(`timed out after ${budgetMs}ms`));
          }, budgetMs);
        });
        // Promise.resolve().then also catches a synchronous throw from the provider.
        return await Promise.race([Promise.resolve().then(() => call(...args)), timeout]);
      } catch (error) {
        outcome = error instanceof GuardTimeout ? "timeout" : "error";
        warn("accounts: sso provider call failed", { method, error: error instanceof Error ? error.message : String(error) });
        // An Error-factory fallback is thrown (a fresh error per failure, so its stack is the failing call's), so a caller can tell an outage from a real answer.
        if (typeof fallback === "function") {
          throw (fallback as () => Error)();
        }
        return fallback;
      } finally {
        clearTimeout(timer);
        options.metrics?.calls?.add(1, { method, outcome });
        options.metrics?.duration?.record(performance.now() - startedAt, { method });
      }
    }) as F;
  return guarded;
}

export function guardSso(sso: { login: SsoLoginPort; admin: SsoAdminPort }, options: SsoGuardOptions = {}): { login: SsoLoginPort; admin: SsoAdminPort } {
  const idpTimeoutMs = options.idpTimeoutMs ?? SSO_IDP_CALL_TIMEOUT_MS;
  const guarded = createGuard(options);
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

/**
 * Counts each fail-closed outage a consumer sees. The guard's own metric says which port call failed; this says
 * which user-facing flow it blocked (`route`), without touching any use case. Rethrows unchanged.
 */
export type SsoRoute = "accept_invitation" | "invite_link_create" | "invite_link_preview" | "invite_link_join";

export function countSsoUnavailable(login: SsoLoginPort, counter: MetricCounter, route: SsoRoute): SsoLoginPort {
  // eslint-disable-next-line no-unused-vars -- `a` is a type-signature name
  const wrap = <A extends unknown[], R>(call: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      try {
        return await call(...a);
      } catch (error) {
        if (error instanceof SsoUnavailableError) counter.add(1, { route });
        throw error;
      }
    };
  return {
    ...login,
    isSsoEnforced: wrap(login.isSsoEnforced.bind(login)),
    isSsoConfigured: wrap(login.isSsoConfigured.bind(login)),
    isDomainClaimedByOtherTenant: wrap(login.isDomainClaimedByOtherTenant.bind(login)),
  };
}
