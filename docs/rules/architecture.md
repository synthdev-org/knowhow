# Architecture Rules

Note: citations of `plan-workstream-*` below name delivery plans that were removed from `docs/plans/` (commit 82fb286); their content is mirrored in this document and in the specs (the former `docs/roadmap.md` was removed 2026-10-17; its last text is `git show 63216c2:knowhow/docs/roadmap.md`).

Normative. Follow unless a rule conflicts with an explicit user instruction — then ask.

## Bet

The system will grow in scope and team size. Optimize for **decoupled, pluggable
modules** over short-term convenience. A slower correct boundary beats a fast
tangled one.

We are deliberately running as a **modular monolith, not microservices, for now** —
one deployable, one database — but that is a deployment choice, not an architecture
concession. Every module boundary must already be drawn as if it were a service
boundary: crossing it today means an in-process call; crossing it later, if a module
is pulled out into its own service, must mean changing wiring at the composition root
only, never rewriting the module's internals or its callers. See "Designing for
extraction" below for what that requires in practice, and `spec-modules.md` for the
current module list and dependency graph this applies to.

## Core rules

1. **Bound every module.** Each module/package owns one domain concept and
   exposes a narrow public interface. Everything else is unexported/internal.
2. **Depend inward only.** Domain logic must not import infrastructure
   (DB, HTTP, queue, vendor SDKs, filesystem). Infrastructure depends on domain,
   never the reverse.
3. **Define ports as interfaces owned by the domain**, not by the adapter.
   Adapters (Postgres, Kafka, REST, gRPC, filesystem) implement domain-defined
   interfaces. Naming: `domain` defines `UserRepository`; `postgres` package
   provides `PostgresUserRepository`.
4. **No framework types in domain code.** Domain structs/functions must not
   reference ORM models, HTTP request/response types, or transport DTOs.
   Map at the boundary.
5. **Wire dependencies at the edge.** Composition/wiring (which adapter backs
   which port) happens in one place — `main`, a DI container, or an app
   bootstrap layer. Business logic never constructs its own infrastructure.
6. **New capability = new module first.** Before adding a method to an
   existing module, ask if it belongs to a new bounded context instead.
   Prefer an extra small module over growing a god-module.
7. **Cross-module calls go through public ports**, never through reaching into
   another module's internals or shared mutable state.
8. **Prefer composition over inheritance/shared base classes** across module
   boundaries.
9. **No cross-module database transactions or shared connections.** A call
   through another module's port must never be wrapped inside the caller's DB
   transaction, and must never assume the callee uses the same database or
   connection — treat every cross-module call as if it could cross a network
   boundary, because one day it might.
10. **Only plain data crosses a port — never framework/DB types or live
    references.** Port signatures take and return DTOs (plain structs/records/
    IDs), not ORM entities, DB cursors, callbacks, or shared mutable objects.
    If it wouldn't survive JSON-serialization over a network, it doesn't belong
    in a cross-module signature.
11. **One module, one data owner, always.** For every table/collection exactly
    one module issues writes and raw reads. Every other module consumes it only
    through that owning module's exposed port/use case — even though today
    they physically share one database. This is what makes "extract this
    module into its own service" a wiring change instead of a schema-untangling
    project.
12. **Port calls must be handled like remote calls.** Callers handle errors/
    timeouts from a cross-module port call explicitly — never assume the call
    always succeeds or that failure means the whole process is dead. Calls
    that mutate state through a port should be idempotent/safe to retry.
13. **Configure each module independently.** A module's adapters, credentials,
    and feature flags are wired under that module's own config namespace at
    the composition root, never commingled with another module's config —
    so its configuration can be lifted wholesale if it's extracted.
14. **A module's importable surface is exactly its declared exports — no deep
    imports.** Nothing outside a module may reach a symbol that isn't part of
    its intentionally exported set (unexported internals in Go; a single
    `index.ts`/barrel re-export in TS, or the language equivalent). This does
    *not* mean collapsing a module's contracts into one god-interface — a
    module should still expose several narrow, purpose-built ports, one per
    real consumer relationship (e.g. indexing exposes a separate port each to
    connectors, search, and reconciliation). The rule is about the *boundary*
    being airtight, not about the *shape* of what crosses it: whatever ports
    it chooses to expose, that's the only door in, and every consumer only
    depends on the narrow port it actually needs.

## Apply DDD/hexagonal — don't cargo-cult it

- Use it where a module has real business rules, invariants, or multiple
  possible backing technologies (storage, payment provider, notification
  channel). This is most of the system given the plugin bet.
- Skip ceremony for trivial CRUD or single-use glue code — a plain function is
  fine. Don't add a port/adapter pair for something with exactly one
  implementation and no plausible second one.
- When in doubt: if the answer to "could this be swapped or extended later
  without a rewrite?" is yes, define the boundary now — it's the cheap moment.

## Designing for extraction (microservice-readiness)

Every module must be written so that pulling it out into its own service is a
matter of changing wiring, not rewriting the module or the code that calls it.
Concretely:

- **A module's public port is its API contract.** Change it with the same care
  as a breaking API change — check and update every caller. Don't casually
  widen a port "just for this one caller"; add a new method or a new port
  instead of leaking a special case into the shared contract.
- **Never let two modules' domain types reference each other's internals
  directly.** Pass IDs and DTOs across the boundary; each module resolves its
  own internal representation from what it's given. If module B needs more
  than an ID from module A, that's a signal A's port is missing a method, not
  that B should reach past it.
- **Assume the callee could be down, slow, or on a different version**, even
  in-process. Cross-module calls that mutate state must be safe to retry; a
  cross-module call must not silently rely on both modules always being
  compiled and deployed together.
- **If extracting a module into its own service would require edits outside
  that module's own package** (beyond the composition root's wiring), the
  boundary is wrong. Fix the boundary before shipping the feature that
  exposed the problem — don't defer it as cleanup.

### Worked examples (knowhow)

Two concrete cases already in this repo, worked through, so "how would we
actually split X out" doesn't have to be re-derived from `main.ts` each time:

- **`packages/admin` onto its own host** — already free. It's a static SPA
  with no in-process dependency on anything; it only calls
  `accounts/adapters/http` over the network from the browser
  (`docs/adr/0005`). Moving it means redeploying its static build elsewhere
  and pointing its API base URL at wherever `accounts/adapters/http` lives —
  config, not code. The one real snag is that its session cookie is
  `SameSite=Lax`, which only works today because a reverse proxy puts
  `/admin` and `/api/accounts` on one origin (`docs/plans/plan-management-
  plane.md` decision D1, "Same-origin premise is load-bearing") — a
  cross-origin deploy has to revisit that (bearer token, or `SameSite=None`
  + explicit CSRF defense), not a boundary problem, a stated deployment
  prerequisite.
- **`wiki/` onto its own server** — mostly free, one real gap. `wiki/app`'s
  use cases (`GetPage`, `Search`, ...) don't depend on `search/app`'s
  concrete `Search`/`GetRef`/`GetRelated` classes; they depend on narrow
  interfaces `wiki/app` itself declares (`SearchQueryPort`/
  `GetRefQueryPort`/`GetRelatedQueryPort` in
  `packages/wiki/src/app/ports.ts`), satisfied structurally — rule 3/14 in
  practice. Splitting wiki out means: (1) a new composition root wiring
  wiki's own Postgres/identity/tenancy adapters exactly as `apps/server`
  does today, (2) injecting a new `HttpSearchClient`-style adapter that
  implements those same three port interfaces by calling out over the
  network, instead of the in-process `search/app` instances — zero changes
  inside `wiki/domain` or `wiki/app`. The one prerequisite: `search/` owns
  no adapters of its own today (`spec-search.md`) — `mcp-server/`'s HTTP
  surface is MCP-protocol-shaped, not a reusable RPC transport — so
  extracting wiki first requires giving `search/app` a real network adapter,
  which is new work, not evidence the boundary is wrong (the port was
  always designed to allow exactly this).

## Directory shape (adapt per language, keep the split)

```
<module>/
  domain/       entities, value objects, domain services, port interfaces
  app/          use cases / application services orchestrating domain + ports
  adapters/     concrete implementations of ports (db, http, queue, external api)
  ports.go|ts   (or domain/ports/) — interface definitions, if not colocated
```

## Red flags — stop and reconsider

- A domain file imports a driver, SDK, or framework package.
- A port interface lives in the adapter package instead of the domain.
- Business rules embedded in a controller/handler/resolver.
- Two modules reading/writing the same table or shared global state directly.
- A "just this once" direct dependency on a concrete adapter instead of its
  port.
- A module whose public surface is larger than its actual number of real
  consumers' needs — trim it.
- A cross-module port call wrapped inside the caller's DB transaction, or
  assuming the callee shares its connection.
- A port signature that takes or returns an ORM model, DB cursor, live object
  reference, or a callback/closure.
- Two unrelated modules' adapters configured from the same shared config
  block, env var namespace, or credential.
- Extracting a module into its own service would touch anything outside that
  module's own package/directory.
- An import path reaching past a module's barrel/exported entry point into an
  internal file (a "deep import").
- One shared facade/interface accumulating methods for unrelated consumers
  instead of each consumer depending on its own narrow port.

## Documented exceptions

- **Rule 11, one-time data migration scripts.** `knowhow/tools/migrate-oidc-to-tier1-sso.ts`
  (`platform/docs/plans/plan-knowhow-phase-3.md` Phase 3) reads `accounts`'s OIDC tables directly
  and writes `knowhow-enterprise`'s `tier1_sso` schema directly, bypassing both modules' own
  ports — a direct violation of rule 11 on its face. Accepted as a narrow, named exception because
  it is a standalone, least-privilege, one-time operational script (two dedicated DB roles, neither
  the table owner nor `BYPASSRLS`, never wired into any composition root or standing module
  dependency), not a runtime cross-module coupling. This is the precedent to reuse — not
  re-litigate — for a future migration/ETL script that needs the same shape: direct, narrowly
  scoped cross-module reads/writes are acceptable for a one-time, least-privilege operational
  script, never for code that runs as part of normal request handling.
  Same carve-out, same shape, extended (2026-09-10 code-review fix) to three sibling
  Phase-4/5 scripts that raw-read/write `accounts.oidc_*`/`tier1_sso.*` for the identical
  reason: `knowhow/tools/cutover-tier1-sso.ts` (plan-knowhow-phase-3.md Phase 4 cutover state
  machine), `knowhow/tools/rollback-orphan-tenant-check.ts` (that phase's rollback-safety
  mitigation), and `knowhow/tools/contract-step-gate.ts` (Phase 5's pre-flight gate before the
  irreversible `oidc_*` table drop) — all standalone, never wired into any composition root, and
  documented in their own header comments as the same carve-out as `migrate-oidc-to-tier1-sso.ts`.
  Extended again (2026-09-26, `plan-workstream-d` Phase 2) to
  `knowhow/tools/delete-cross-tenant-links.ts` — the explicitly-invoked, `--confirm`-gated
  remediation companion to `detect-cross-tenant-links.ts`'s own recurring-audit exception below. It
  `DELETE`s flagged `links` rows and `INSERT`s their full content into `cross_tenant_link_backup`
  before doing so, bypassing `indexing/`'s own `GraphStore`/`DocumentStore` ports, via a dedicated,
  least-privilege, non-superuser, non-`BYPASSRLS` role, never wired into any composition root or
  standing module dependency, and never run on a recurring cadence — the same shape as
  `migrate-oidc-to-tier1-sso.ts` and its three siblings above, not the read-only recurring category
  below (which explicitly excludes any write path).

- **Rule 11, standalone recurring read-only audit scripts (a second, narrower exception category —
  not the one above stretched to cover a different shape).** The one-time-script exception above is
  scoped explicitly to a *single invocation*: "acceptable for a one-time, least-privilege operational
  script, never for code that runs as part of normal request handling." A permanent, nightly-recurring
  script does not fit that framing on its own terms, even though it also isn't normal request
  handling — it needs its own accepted category, not a silent stretch of the one-time one.
  `knowhow/tools/detect-cross-tenant-links.ts` (`plan-workstream-d` Phase 2) is the
  first real instance of this category, built as of this writing. It reads `entities`/`links`
  directly, bypassing `indexing/`'s own `GraphStore`/`DocumentStore` ports, on a permanent nightly
  cadence (tenant enumeration goes through `tenancy/`'s own `TenantLister` port instead — not a
  bypass of that module's own boundary, since `tenancy/`'s enumeration logic isn't itself what's
  being audited). Accepted because the script's entire purpose is verifying that another module's
  own RLS/data-ownership guarantees are actually holding — an audit built from the audited module's
  own port/use case would share whatever code path (and whatever bug) it is trying to independently
  catch, defeating the point of the check.
  This category is scoped tightly, narrower than the one-time exception in a different dimension
  (duration) but no looser in every other dimension:
  1. **Strictly read-only, never a write path.** A companion remediation script that deletes flagged
     rows (e.g. `knowhow/tools/delete-cross-tenant-links.ts`) is explicitly invoked per use, not
     scheduled recurring, and falls under the one-time-script exception above instead — this category
     never covers a write.
  2. **A dedicated, least-privilege, non-superuser, non-`BYPASSRLS` role**, scoped to `SELECT` only on
     the specific tables being audited — same discipline as the one-time exception's roles.
  3. **Every read stays tenant-scoped** via the same `SET LOCAL app.tenant_id`/RLS discipline every
     other tenant-scoped read in this codebase already uses. Checking for cross-tenant leaks is never
     itself a reason to grant a cross-tenant, `BYPASSRLS` shortcut — the audit loops per-tenant, one
     RLS-scoped read at a time, exactly like every other tenant-scoped caller.
  4. **Never wired into any composition root as application logic.** The recurring cadence comes from
     an OS-level scheduler (a cron/systemd timer under `infra/ansible`, the same shape
     `infra/ansible/roles/backup/`'s nightly `pg_dump` cron already uses for a different standalone,
     recurring, operational script) invoking the standalone script as its own process — not a job
     registered inside `apps/server`'s own in-process scheduler alongside `indexing/`'s real
     composition-root-owned background jobs (RAPTOR, community detection, cross-file resolution).
  This is the precedent to reuse for a future recurring, read-only, cross-module integrity check that
  needs the same shape — it does not license stretching either exception to cover a write path run on
  a schedule, or a non-audit recurring job that could instead be built as a real module-owned use
  case.

## When extending existing code

- Check which module owns the concept before writing. If none does, propose
  one rather than bolting onto the nearest existing file.
- Keep the existing boundary intact even if it costs an extra interface — do
  not collapse layers to save typing.
