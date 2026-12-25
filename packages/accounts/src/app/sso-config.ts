// Management-plane SSO configuration use cases. CASL is checked here, before the port is called; the tenant comes
// only from the caller's session, never from request input. The plugin owns validation, storage and secrets.
import type { SsoAdminPort, SsoConfigResult, SsoOidcConfig } from "@knowhow/tier1-ports";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { claimableEmailDomain } from "../domain/email-domain.js";
import { ValidationError } from "../domain/errors.js";
import type { Role } from "../domain/role.js";

type Admin = Pick<SsoAdminPort, "configure" | "update" | "getConfig" | "disable">;

export interface SsoConfigInput {
  actingRole: Role;
  tenantId: string;
}

export interface SsoConfigFields {
  issuer: string;
  clientId: string;
  clientSecret: string;
  allowedEmailDomain: string;
}

// Explicit pick: nothing but these fields (never the acting role) crosses the port.
const fieldsOf = (i: SsoConfigInput & SsoConfigFields) => ({
  tenantId: i.tenantId,
  issuer: i.issuer,
  clientId: i.clientId,
  clientSecret: i.clientSecret,
  allowedEmailDomain: i.allowedEmailDomain,
});

/** Host-side domain rule, applied before any plugin sees the value: normalised, and never a public mail provider. */
function claimable(domain: string): string | null {
  try {
    return claimableEmailDomain(domain);
  } catch (error) {
    if (error instanceof ValidationError) return null;
    throw error;
  }
}

const INVALID_DOMAIN = { ok: false, reason: "invalid_domain" } as const;

export class GetSsoConfig {
  constructor(private readonly deps: { admin: Admin }) {}

  async execute(input: SsoConfigInput): Promise<{ ok: true; config: SsoOidcConfig | null } | { ok: false; reason: "unavailable" }> {
    assertCan(defineAbilityFor(input.actingRole), "read", "SsoConfig");
    return this.deps.admin.getConfig(input.tenantId);
  }
}

export class ConfigureSso {
  constructor(private readonly deps: { admin: Admin }) {}

  async execute(input: SsoConfigInput & SsoConfigFields): Promise<SsoConfigResult> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "SsoConfig");
    const domain = claimable(input.allowedEmailDomain);
    if (domain === null) return INVALID_DOMAIN;
    return this.deps.admin.configure({ ...fieldsOf(input), allowedEmailDomain: domain });
  }
}

export class UpdateSsoConfig {
  constructor(private readonly deps: { admin: Admin }) {}

  async execute(input: SsoConfigInput & SsoConfigFields & { ssoEnforced?: boolean }): Promise<SsoConfigResult> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "SsoConfig");
    const domain = claimable(input.allowedEmailDomain);
    if (domain === null) return INVALID_DOMAIN;
    return this.deps.admin.update({ ...fieldsOf(input), allowedEmailDomain: domain, ssoEnforced: input.ssoEnforced });
  }
}

export class DisableSso {
  constructor(private readonly deps: { admin: Admin }) {}

  async execute(input: SsoConfigInput): ReturnType<SsoAdminPort["disable"]> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "SsoConfig");
    return this.deps.admin.disable(input.tenantId);
  }
}
