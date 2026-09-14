// packages/accounts/src/domain/sso-provider-noop.ts — the fail-closed default `SsoProvider`
// (spec-tier1-sso-extraction-port.md "No-op default" table, EP8). Every method resolves
// synchronously-in-shape (no I/O, never throws) to one of the two uniform behaviors the spec
// defines: reads answer as if SSO were never configured, mutations answer "unavailable". Wired at
// apps/server's composition root by `resolveTier1SsoProvider` (apps/server/src/main.ts,
// plan-knowhow-phase-3.md Phase 4, docs/adr/0009-tier1-plugin-loading-mechanism.md Gate 1/Gate 2)
// whenever `@knowhow/enterprise` is absent, `TIER1_PLUGIN_ENABLED=false`, or (self-hosted only) no
// valid Tier 1 license is present.

import type {
  CompleteSsoLoginInput,
  CompleteSsoLoginResult,
  ConfigureSsoOidcInput,
  LinkProvisionedUserInput,
  LinkProvisionedUserResult,
  ResolveSsoLoginMethodInput,
  ResolveSsoLoginMethodResult,
  SsoConfigResult,
  SsoDisableResult,
  SsoGetConfigResult,
  SsoProvider,
  UpdateSsoOidcInput,
} from "@knowhow/tier1-ports";

export class NoOpSsoProvider implements SsoProvider {
  async resolveLoginMethod(_input: ResolveSsoLoginMethodInput): Promise<ResolveSsoLoginMethodResult> {
    return { method: "password" };
  }

  async isSsoEnforced(_tenantId: string): Promise<boolean> {
    return false;
  }

  async completeLogin(_input: CompleteSsoLoginInput): Promise<CompleteSsoLoginResult> {
    return { ok: false, reason: "idp_unavailable" };
  }

  async linkProvisionedUser(_input: LinkProvisionedUserInput): Promise<LinkProvisionedUserResult> {
    return { ok: false, reason: "unavailable" };
  }

  async configure(_input: ConfigureSsoOidcInput): Promise<SsoConfigResult> {
    return { ok: false, reason: "unavailable" };
  }

  async update(_input: UpdateSsoOidcInput): Promise<SsoConfigResult> {
    return { ok: false, reason: "unavailable" };
  }

  async disable(_tenantId: string): Promise<SsoDisableResult> {
    return { ok: false, reason: "unavailable" };
  }

  async getConfig(_tenantId: string): Promise<SsoGetConfigResult> {
    return { ok: true, config: null };
  }
}
