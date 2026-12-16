# 0002. Marketing/brochure site: a separate module, not a separate deployable

## Status

Superseded (2026-12-16). The marketing site moved out of this repo to `synthdev-org-site`, so
that this repo can be public and holds only what deploys. `apps/server` now serves only the
agent-skill download on the port the site used (`bootstrap/skills-server.ts`). The text below is
kept as history.

## Revision note

This ADR originally decided the marketing/brochure site should be its own deployable under
`apps/` (e.g. `apps/marketing`), separate from `apps/server`. That decision is reversed here.
The original reasoning (no dependency on any `spec-modules.md` module, no authentication/tenancy
surface, a static/CDN scaling profile) is still correct as a description of the marketing site —
but none of those three properties actually require a *second deployable* for them to hold. They
only require a clean *module* boundary, which is a weaker and cheaper thing to guarantee:

- Having no dependency on `search`/`tenancy`/etc. doesn't force separation — `reconciliation/` is
  also a zero-dependency module in `spec-modules.md`'s list and still ships inside `apps/server`.
- Being public/unauthenticated doesn't force separation — a single process can serve both a public
  route and auth-gated routes (`/wiki`) side by side; nothing about HTTP requires one process per
  auth policy.
- The static/CDN scaling argument is the only one with real teeth, but it only requires the
  marketing content to be a statically-built bundle — not that the process serving it, at least
  initially, be a separate deployable with its own CI pipeline and Docker image.

This directly contradicted the modular-monolith bet this repo has otherwise committed to:
`spec-modules.md`'s "one deployable process... for now," `docs/rules/architecture.md`'s
"designing for extraction" (draw every boundary as if it were a service boundary, but stay one
process until there's a concrete forcing function), and — most pointedly — `spec-wiki.md`'s own
history: an earlier version of that spec proposed a separate static-site-plus-repo design for the
wiki, and it was deliberately merged into the single deployable specifically to avoid this exact
kind of premature split (see `spec-wiki.md`'s "Revision note"). The original version of this ADR
applied that lesson to the wiki and then contradicted it for the marketing site in the same
breath.

## Correction (post-implementation)

"Mounted as a route" (below) describes the *decision* — one deployable, no new `apps/*` entry —
not the literal request-handling mechanism. As actually built, the marketing site gets its own
dedicated `node:http` listener on its own port (`bootstrap/marketing-server.ts`,
`MARKETING_HTTP_PORT`, default 3620), started alongside `mcp-server/`'s and `wiki/`'s own
listeners in the same `apps/server` process — never a sub-path mounted on a shared HTTP server. A
fronting reverse proxy is what maps public paths (`/`, `/wiki`, `/mcp`, ...) onto these per-surface
ports on one origin. See `spec-modules.md`'s "HTTP surface topology" for the full picture and
`docs/plans/plan-management-plane.md` decision D1, which states this pattern explicitly for the
two surfaces (`accounts/`, `packages/admin`) added after this ADR.

## Context

The marketing/brochure site (landing page, product description, sign-up flow, etc.) is distinct
from the wiki (`docs/specs/spec-wiki.md`), which is the live, multi-tenant, authenticated
knowledge-base surface. It isn't part of `spec-modules.md`'s module graph at all — it has no
dependency on `search`, `tenancy`, `identity`, or any other module in that list — and it's public
and unauthenticated, unlike every route the wiki serves.

It does, however, share the same practical need `packages/ui` was built for
(`docs/adr/0003-ui-component-library-package.md`): rendering real UI, which the backend's
NodeNext-only `tsconfig.base.json` cannot compile. Whatever holds the marketing site's code needs
the same kind of build-tooling carve-out `packages/ui` already has — that part of the original
reasoning was right and is unchanged.

## Decision

The marketing site is its own bounded module — no ports into any `spec-modules.md` module, no
`identity`/`tenancy` wiring, not registered in `tools/module-graph.json` (same reasoning as
`packages/ui`: it isn't part of that graph) — but it ships inside the **same single deployable**
as `apps/server`, mounted as a route alongside `wiki/` and `mcp-server/`, not as a new entry under
`apps/`.

Concretely, it's a Next.js static-export site (consuming `packages/ui`'s components — see
`docs/adr/0003`) living at `packages/marketing`, isolated from the backend build the same way
`packages/ui` is (own tsconfig, excluded from root `tsconfig.json`'s `tsc -b` references, excluded
from `.dependency-cruiser.cjs`'s scan). `apps/server`'s composition root serves its static build
output at a mount point (e.g. `/`), the same way it wires in `wiki/`'s and `mcp-server/`'s
adapters — the marketing site just happens to have no domain/app layer behind its adapter, because
it has no business logic to speak of.

Extraction to an independent deployable, or to a fully external static host/CDN, remains available
later — that's what "designing for extraction" means in practice — but the trigger for that move
should be a concrete need (a genuinely independent release cadence, a different team owning it,
real infra cost from bundling its static assets into the KB server's image), not a speculative one
decided before either the marketing site or a second deployable exists.

## Consequences

- No second entry appears under `apps/` for this. `apps/server` remains the only deployable, now
  serving three route groups: `mcp-server/` (`/mcp`), `wiki/` (`/wiki`), and the marketing site
  (e.g. `/`) — all wired at the same composition root.
- `packages/marketing` is, like `packages/ui`, a deliberate exception to "every `packages/*` is a
  domain module" (see `docs/adr/0003`'s Consequences) — carved out of the backend's
  typecheck/boundary-lint pipeline for the same real reason (JSX/DOM incompatibility with
  `tsconfig.base.json`), not for a speculative process-boundary reason.
- The marketing site becomes `packages/ui`'s first real consumer (see the correction to
  `docs/adr/0003` and `docs/synthesisui.md` — the wiki's actual display app,
  `packages/wiki/src/adapters/http/display.ts`, deliberately does not use it).
- Build/deploy machinery (Dockerfile, CI) needs a step that builds `packages/marketing`'s static
  output before/alongside `apps/server`'s own build, so the composition root has something to
  serve — an implementation detail for whoever builds this, not a design fork.
- If the marketing site later needs dynamic, authenticated functionality (e.g. a real sign-up flow
  backed by `tenancy/`), that's a concrete forcing function worth revisiting this decision against
  — not a reason to have started separate.
