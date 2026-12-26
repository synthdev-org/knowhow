// The fail-closed default SSO port pair, used whenever no SSO plugin is loaded: password login only.
// Never throws, no I/O.
import type { SsoAdminPort, SsoLoginPort } from "@knowhow/tier1-ports";

export const NoOpSsoLoginPort: SsoLoginPort = {
  resolveLoginMethod: () => Promise.resolve({ method: "password" }),
  completeLogin: () => Promise.resolve({ ok: false, reason: "idp_unavailable" }),
  linkIdentity: () => Promise.resolve({ ok: false, reason: "unavailable" }),
  abandonLogin: () => Promise.resolve({ ok: true }),
  isSsoEnforced: () => Promise.resolve(false),
  isSsoConfigured: () => Promise.resolve(false),
  isDomainClaimedByOtherTenant: () => Promise.resolve(false),
};

export const NoOpSsoAdminPort: SsoAdminPort = {
  configure: () => Promise.resolve({ ok: false, reason: "unavailable" }),
  update: () => Promise.resolve({ ok: false, reason: "unavailable" }),
  getConfig: () => Promise.resolve({ ok: true, config: null }),
  disable: () => Promise.resolve({ ok: false, reason: "unavailable" }),
};

export const NOOP_SSO = { login: NoOpSsoLoginPort, admin: NoOpSsoAdminPort } as const;
