# 0004. Authorization library for `accounts/`: CASL over Casbin, Cerbos, accesscontrol, and Oso

## Status

Accepted

## Context

The new `accounts/` module (users/companies, admin-vs-member roles) is being specced to cover
**management-plane authorization only** — who can invite/remove teammates, manage API keys, and
change tenant settings — deliberately scoped apart from query-time authorization, which stays
`identity/`'s per-credential `accessLevel` concept, untouched.

Rather than hand-roll role checks, established FOSS RBAC libraries for the TypeScript/Node stack
(`docs/adr/0001`) were evaluated against this repo's constraints: `docs/rules/architecture.md`'s
modular-monolith bet (one deployable, for now) and its rule 4 ("no framework types in domain
code") and rule 10 ("only plain data crosses a port") — authorization logic needs to live in
`accounts/domain` as plain, unit-testable functions per the mandatory testing pyramid
(`docs/rules/rule-testing.md`), not as a framework-coupled dependency or an external service call.

## Decision

Adopt **CASL** (`@casl/ability`) as the authorization library backing `accounts/`'s admin-vs-member
checks.

Considered and rejected:

- **Casbin** — comparably popular (~200K weekly downloads), but its policy-file/PERM-metamodel
  approach externalizes rules into config rather than domain code, sitting awkwardly against
  "ports own the domain logic."
- **Cerbos** — a genuinely strong self-hosted authorization engine, but it runs as a separate
  service/sidecar. Pulling in a new deployable for a two-role check directly contradicts this
  repo's explicit "modular monolith, not microservices, for now" bet.
- **`accesscontrol` (npm)** — simpler and would technically work, but has far less maintenance
  momentum than CASL and no growth path into conditional/ABAC-style rules if scope expands.
- **Oso** — the original open-source library was sunset by Oso Inc. in favor of the commercial Oso
  Cloud product, so it no longer qualifies as FOSS-and-actively-maintained in the way it used to.
- **Permit.io** — SaaS-first; policy authoring/sync depends on their hosted platform, which doesn't
  fit "avoid a new external dependency" for a self-hosted monolith.

CASL was chosen because it is TypeScript-first and isomorphic, has ~500K weekly downloads and
active maintenance, runs in-process (no new deployable), and expresses ability rules as plain
data/logic with no framework coupling — fitting rules 4 and 10 directly, and giving `accounts/`
room to grow into conditional/ABAC-style rules later without a rewrite, should query-time
authorization ever be revisited.

## Consequences

- `accounts/domain` (once specced) takes a dependency on `@casl/ability`, scoped to that module's
  own config/dependency namespace per architecture rule 13 — no other module needs to know it's
  there.
- Admin/member role checks (can-invite, can-manage-API-keys, etc.) are expressed as CASL ability
  rules — plain logic, unit-tested directly with no mocking, matching the testing pyramid's
  "unit tests are the majority" rule.
- No new deployable or sidecar is introduced, keeping the current one-process/one-database shape
  intact.
- If a future requirement needs per-user query-time restrictions beyond `identity/`'s
  per-credential `accessLevel`, CASL's ability model can express that without swapping libraries —
  this decision doesn't foreclose that path.
- Should the FOSS-authorization landscape shift again (as it did with Oso), this decision should be
  revisited via a new ADR rather than silently amended in place.

## Related

- `docs/adr/0001-implementation-language-typescript-over-go.md`
- `docs/rules/architecture.md`
- `docs/rules/rule-testing.md`
- `docs/specs/spec-identity.md`
- `docs/specs/spec-tenancy.md`
- `docs/specs/spec-accounts.md`
