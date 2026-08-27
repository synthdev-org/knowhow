// accounts/app's thin authorize-then-delegate wrapper around identity/'s
// OAuthClientRegistrar port (docs/plans/plan-oidc-machine-credentials.md
// Phase 3; spec-oidc-machine-credentials.md Decision 8). Mirrors
// issue-api-key.ts's shape exactly, with one difference: the registrar's
// `RegisterOutcome` is a typed success/failure union (unreachable issuer /
// host-not-allowed / malformed-document / proof-token-invalid / conflict),
// not a thrown error — this wrapper passes it through UN-COLLAPSED, since
// Phase 4's admin UI needs to show distinct copy per failure reason (the
// plan's own "Tests" subsection calls this out as a dedicated required case,
// not an incidental detail of "delegates to the port").
//
// Naming-collision note (task instructions): identity/'s own barrel exports
// a class ALSO named `RegisterOAuthClient` with a different shape (it just
// orchestrates discover-then-verify-then-persist, since identity/ has no
// role concept). accounts/'s own class here is named
// `RegisterAccountOAuthClient` in this module's barrel to keep both
// importable in the same file without an alias.

import type { AccessLevel, OAuthClientRegistrar, RegisterOutcome } from "@knowhow/identity";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface RegisterAccountOAuthClientDeps {
  oauthClientRegistrar: OAuthClientRegistrar;
}

export interface RegisterAccountOAuthClientInput {
  actingRole: Role;
  tenantId: string;
  issuer: string;
  clientId: string;
  accessLevel: AccessLevel;
  proofToken: string;
}

export class RegisterAccountOAuthClient {
  constructor(private readonly deps: RegisterAccountOAuthClientDeps) {}

  async execute(input: RegisterAccountOAuthClientInput): Promise<RegisterOutcome> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "OAuthClient");
    return this.deps.oauthClientRegistrar.register({
      tenantId: input.tenantId,
      issuer: input.issuer,
      clientId: input.clientId,
      accessLevel: input.accessLevel,
      proofToken: input.proofToken,
    });
  }
}
