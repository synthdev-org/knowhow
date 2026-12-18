# 0010. A new `projects/` module, and a runtime `ConnectorInstanceSource` port

## Status

Accepted (2026-12-18). The owner ratified spec-projects.md D1, D5, D8 by instructing implementation of the whole plan. The runtime `ConnectorInstanceSource` seam (Phase 1) is built; `packages/projects/` is not yet.
Number note: 0009 was used by a since-removed ADR (`0009-tier1-plugin-loading-mechanism.md`); its number is not reused.

## Context

Connector sources exist today only as operator env JSON (`CONNECTORS_*_INSTANCES`), read once at boot
by `connectors/runtime`; `connectors/webhook` is the one exception, with DB-backed, admin-managed
container config. `docs/plans/plan-project-onboarding.md` adds named **projects** (a group of
connector sources plus a shared indexing policy) that an admin creates in the UI with no restart. Three
architecture questions follow, each decided here.

## Decision

1. **`packages/projects/` is a new module (architecture rule 6), not extra surface on
   `connectors/runtime` or `accounts/`.** A project spans several connector types and owns its own data
   (`project`, `project_source`, RLS per `spec-tenancy.md`). `connectors/runtime` owns sync state and
   scheduling; adding project CRUD would make it a god-module. `accounts/` owns human users and
   authorization and, per the webhook precedent, only wraps other modules' admin ports. `projects/`
   depends on `tenancy/` (and `crypto/` from Phase 7A) and on **no connector module**: source-type
   knowledge arrives through an injected `SourceTypeDescriptor` registry, the same microkernel pattern
   as `connectors/runtime`'s `ConnectorRegistry`. Standard `domain/app/adapters` split, barrel-only
   exports (rule 14), registered in `tools/module-graph.json` and `.dependency-cruiser.cjs`.
2. **`connectors/runtime` gains a consumer-owned port `ConnectorInstanceSource`**
   (`list(): Promise<readonly ConnectorInstanceConfig[]>`, plain data, rule 3/10). The runtime asks it
   each tick instead of holding a boot-time array; a failing source keeps the last good list (rule 12).
   Rejected: restart-on-change (defeats the goal); a direct DB read in the runtime (breaks rule 11).
   `projects/` and the runtime never import each other: the composition root adapts `projects/`'s
   `ListActiveProjectSources` DTOs to `ConnectorInstanceConfig` (instance key
   `project-<projectId>-<source>`), and composes them with the env-derived static source.
3. **Coexistence: env wins on collision.** The composite source is the union of the two; on a
   `(tenant, source, containerKey)` collision the env-declared instance wins, and the shadowed project
   source is surfaced with status `shadowed`, never silently dropped. No automatic import of env
   instances. A collision is also rejected at write time.

## Consequences

- `spec-modules.md` gains a `projects/` entry, a dependency-graph edge to `tenancy/`, data ownership of
  `project`/`project_source`, composition-root wiring, and the runtime's new port (amended 2026-12-17).
  `accounts/` gains a `projects/` dependency (management-plane wrappers only), `apps/server` wires it.
- Extracting `projects/` into a service later means changing composition-root wiring only.
- Two policy writes cross modules (a source's override and clear-on-create/delete go through
  `indexing/`'s `ContainerIndexingPolicyAdmin`; reads go through a new `indexing/`-owned
  `ProjectPolicyLookup` port, Phase 4), never a shared table or transaction (rules 9, 11).
- Staleness across replicas is bounded by a cache TTL (spec D7), not solved.
- Cost: an extra module and adapter layer for what is, for `code` in v1, mostly CRUD; accepted because the
  boundary is where credentialed sources (Phase 8) and the privacy guarantee land.
- Risk carried to Phase 4: Piece 1's persisted stamp has no project tier (see `spec-projects.md`
  "Piece 1 verification").
