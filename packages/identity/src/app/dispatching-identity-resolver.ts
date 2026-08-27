// Phase 2 (docs/plans/plan-oidc-machine-credentials.md "mcp-server/'s edge
// routing + composition-root DispatchingIdentityResolver"). The
// composition-root fan-out for `IdentityResolver`: routes an incoming
// `Credential` to the sub-resolver registered for its `kind`, or reports
// `unauthenticated` when no resolver is wired for that kind — the same
// externally observable outcome as an unresolvable credential today, so a
// kind with no registered resolver (e.g. `oauth` when
// `IDENTITY_OAUTH_ENABLED=false`) never falls through to the wrong resolver.
// Pass-through only — this class holds no branching logic of its own beyond
// the dispatch itself (rule-testing rule 4: fakes only at ports).

import type { Credential } from "../domain/credential.js";
import type { IdentityResolver, Resolved } from "../domain/identity-resolver.js";

export class DispatchingIdentityResolver implements IdentityResolver {
  constructor(private readonly resolvers: Partial<Record<Credential["kind"], IdentityResolver>>) {}

  async resolve(credential: Credential): Promise<Resolved> {
    const resolver = this.resolvers[credential.kind];
    if (resolver === undefined) {
      return { ok: false, reason: "unauthenticated" };
    }
    return resolver.resolve(credential);
  }
}
