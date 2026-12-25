// The fail-closed default SSO port pair, used whenever no SSO plugin is loaded: password login only.
// Never throws, no I/O.
import type { SsoAdminPort, SsoLoginPort } from "@knowhow/tier1-ports";

export const NoOpSsoLoginPort: SsoLoginPort = {
  resolveLoginMethod: async () => ({ method: "password" }),
  completeLogin: async () => ({ ok: false, reason: "idp_unavailable" }),
  linkIdentity: async () => ({ ok: false, reason: "unavailable" }),
  abandonLogin: async () => ({ ok: true }),
  isSsoEnforced: async () => false,
  isSsoConfigured: async () => false,
  isDomainClaimedByOtherTenant: async () => false,
};

export const NoOpSsoAdminPort: SsoAdminPort = {
  configure: async () => ({ ok: false, reason: "unavailable" }),
  update: async () => ({ ok: false, reason: "unavailable" }),
  getConfig: async () => ({ ok: true, config: null }),
  disable: async () => ({ ok: false, reason: "unavailable" }),
};

export const NOOP_SSO = { login: NoOpSsoLoginPort, admin: NoOpSsoAdminPort } as const;
