# 0005. `packages/admin`: a client-rendered SPA for tenant self-service, same non-module shape as `packages/ui`/`packages/marketing`

## Status

Accepted

## Context

`spec-accounts.md`, `spec-webhook-connector.md`, and `spec-licensing.md` between them specify a
full backend for tenant self-service — register a company, invite/manage teammates, issue/list/
revoke API keys, create/manage webhook containers and their tokens, view license status — but
none of them build a transport. `spec-accounts.md` says so explicitly in its own Non-goals: "Any
HTTP/UI transport... are separate, later work." That work is now being scoped
(`docs/plans/plan-management-plane.md`), which raises the same question `docs/adr/0002` and
`docs/adr/0003` already answered once for the marketing site and the component library: what kind
of package is a real, browser-facing UI in a backend-only, NodeNext-only monorepo, and does it
need its own deployable?

This case differs from both existing precedents in one load-bearing way:

- **`packages/marketing`** is fully static and unauthenticated — a Next.js static export with no
  backend calls at runtime.
- **`wiki/`'s display app** (`packages/wiki/src/adapters/http/display.ts`) is dynamic and
  server-rendered, but deliberately framework-free — a hand-rolled renderer, per its own header
  comment, because its brief was "this can be simple." It reads `packages/ui`'s components exist
  and still declines to use them.
- **The admin webapp needs real interactivity that neither precedent covers**: authenticated
  sessions, forms with validation and mutation (invite a teammate, issue a token, disable a
  container), tables with row-level actions (revoke, list, disable), and a "shown once, copy this
  token now" flow — exactly the CRUD-heavy shape `packages/ui`'s component manifest
  (`ds-table`, `ds-field`, `ds-modal`, `ds-tabs`, etc.) was actually built for. `docs/adr/0003`
  anticipated this: "packages/ui is free to evolve independently... [if] a genuine cross-cutting
  need arises later, that should be re-evaluated explicitly" — this is that re-evaluation, and the
  answer is that the admin webapp, not the marketing site, is `packages/ui`'s real proving ground.

None of this requires a new deployable, though. `wiki/` already establishes that a dynamic,
per-request-authenticated, tenant-aware surface can live inside the single `apps/server` process
(`spec-modules.md`'s modular-monolith bet; `docs/rules/architecture.md`'s "designing for
extraction" — draw the boundary, don't pay for the split until something forces it). The
authenticated, dynamic *behavior* the admin webapp needs is just calls from the browser to
`accounts/adapters/http`'s JSON API (see `spec-accounts.md`'s HTTP transport amendment) using the
session `accounts/domain` already models — nothing about that requires server-side rendering or a
second process, only a build tool that can produce a browser bundle, same underlying need
`packages/ui`/`packages/marketing` already carved an exception for.

## Correction (post-implementation)

"Mounted as a static route" (below) describes the *decision* — ships inside `apps/server`, no new
`apps/*` entry — not the literal request-handling mechanism. As actually built, `packages/admin`
gets its own dedicated `node:http` listener on its own port (`bootstrap/admin-server.ts`,
`ADMIN_HTTP_PORT`, default 3640), started alongside every other surface's own listener in the same
`apps/server` process — never a sub-path mounted on a shared HTTP server. A fronting reverse proxy
maps `/admin` (and `/api/accounts`) onto these per-surface ports on one public origin — a stated
deployment prerequisite, since the session cookie's `SameSite=Lax` posture depends on that one
origin holding (`docs/plans/plan-management-plane.md` decision D1). See `spec-modules.md`'s "HTTP
surface topology" for the full picture across every surface, and `docs/rules/architecture.md`'s
"Designing for extraction" worked examples for what moving `packages/admin` off that shared origin
would actually require.

## Decision

**`packages/admin` is a new non-module presentation package**, carved out of the backend build
exactly like `packages/ui` and `packages/marketing` (`docs/adr/0003`'s Decision, applied a third
time — no new reasoning needed, the pattern already generalizes):

- Its own `tsconfig.json` — not extending `tsconfig.base.json`, not `composite`, `jsx: "react-jsx"`
  and DOM libs enabled. Not added to root `tsconfig.json`'s `references`; not added to
  `tools/module-graph.json`; excluded from `.dependency-cruiser.cjs`'s scan. Backend isolation is
  structural (no backend `package.json` depends on it), same enforcement `docs/adr/0003` already
  established.
- **Unlike `packages/marketing`, it is a client-rendered single-page app (Vite + React), not a
  static-export Next.js site.** The build output is still static assets (HTML/JS/CSS) — same
  "ships as a bundle the composition root serves" shape as marketing — but every screen fetches
  and mutates data at runtime by calling `accounts/adapters/http`'s JSON API from the browser,
  authenticated by the session token that login endpoint issues. No server-side rendering, no
  Node runtime of its own: the dynamism lives in the browser and in the already-existing backend,
  not in a new server process.
- Consumes `packages/ui` (`@knowhow/ui`) directly — its first consumer whose screens are actually
  what that component library's manifest was built for (forms, tables, modals, tabs), as opposed
  to `packages/marketing`'s landing-page composition of `Button`/`Badge`/`Card`/`Stat`/`Avatar`.
- **Ships inside the single `apps/server` deployable**, mounted as a static route (e.g. `/admin`)
  alongside `mcp-server/` (`/mcp`), `wiki/` (`/wiki`), and the marketing site (`/`) — no new entry
  under `apps/`. The composition root serves its built assets the same way it already serves
  `packages/marketing`'s.
- Has no domain/app layer of its own — like the marketing site, it has no business logic to
  speak of; every mutation and query it performs is a call to an existing, already-specced port
  (`accounts/app`'s use cases, reached over its new HTTP adapter). It owns no schema, no ports, no
  use cases.

## Consequences

- No second entry appears under `apps/`. `apps/server` now serves four route groups:
  `mcp-server/` (`/mcp`), `wiki/` (`/wiki`), the marketing site (`/`), and `packages/admin` (e.g.
  `/admin`) — all wired at the same composition root, all in one process, one Docker image.
- `packages/admin` becomes `packages/ui`'s second real consumer, and its first consumer exercising
  the component library's interactive surface (forms/tables/modals) rather than its static
  marketing surface — closing the loop `docs/adr/0003` left open ("if a genuine cross-cutting need
  arises later... re-evaluate explicitly").
- Build/deploy machinery (`Dockerfile`, CI) needs a step that builds `packages/admin`'s static
  output before/alongside `apps/server`'s own build and `packages/marketing`'s — the same kind of
  addition `docs/adr/0002`'s Consequences already flagged for marketing, now needed a second time.
- Because all real behavior is client-side calls against `accounts/adapters/http`, that HTTP
  adapter's endpoint contracts (request/response JSON shapes, session-cookie/token handshake) are
  the actual API surface this package depends on — see `spec-accounts.md`'s transport amendment
  for what those are. Changing that adapter's response shapes is a breaking-API-change to
  `packages/admin`, even though no `tools/module-graph.json` edge encodes that dependency (the
  same "backend isolation is structural, not lint-enforced" property `docs/adr/0003` already
  accepted for `packages/marketing`'s dependency on `packages/ui`).
- Session handling (storing the token, attaching it to requests, redirecting on `401`/expired
  sessions) lives entirely inside `packages/admin` — `accounts/`'s backend already models
  `Session`/`SessionStore`, so nothing new is decided here about *how* sessions work, only that
  this package is the first thing that actually has to hold one across page loads (e.g. in an
  HTTP-only cookie set by the login response, not `localStorage`, to keep the token off the page's
  own JS reach).
- If a genuinely public, unauthenticated self-signup flow (as opposed to the authenticated
  post-login management screens) ends up needing its own independent release cadence or a
  different visual identity from the rest of the admin app, that's a concrete forcing function to
  reconsider splitting it out — not a reason to start split, per the same principle `docs/adr/0002`
  already applied to the marketing site.

## Amendment (2026-08-08): nav/dashboard shell — applied

`docs/specs/spec-connector-health.md` (Decision 4) is the point where this ADR's implicit
"no nav pattern here to extend" premise stops holding. Every screen this ADR anticipated
(`MembersScreen`, `ApiKeysScreen`, `LicenseScreen`, `ConflictsScreen`) was reached, until now, by
`packages/admin/src/App.tsx`'s bare `location.pathname` switch with no surrounding chrome — no
persistent nav, no app shell, each screen rendered standalone. That PRD adds `AppShell.tsx`, a
persistent layout wrapping every route, composed from `@knowhow/ui`'s existing `Topbar` +
`Navbar`/`NavbarItem` + `Sheet`/`SheetOverlay`/`SheetPanel` primitives (not a new `@knowhow/ui`
component — see that PRD's own Decision 4 for why), plus this app's own `aria-current`/skip-link/
breakpoint-collapse wiring none of those primitives provide out of the box. `/admin` becomes a
real post-login landing route (a dashboard, not a redirect to `/admin/members`), and every
existing screen is wrapped by, not rewritten for, the new shell — this ADR's Decision ("has no
domain/app layer of its own... every mutation and query it performs is a call to an existing,
already-specced port") and Consequences are otherwise unchanged: still no second `apps/` entry,
still served inside the single `apps/server` deployable, still zero business logic living in this
package. See `spec-connector-health.md`'s own Decision 4 and Build Unit 1 for the full detail this
ADR doesn't restate.
