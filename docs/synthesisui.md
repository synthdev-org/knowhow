# SynthesisUI theming — status

`synthesisui` (https://www.synthesisui.com/) was initialized against this repo. It added:

- A `<!-- synthesisui:start -->…<!-- synthesisui:end -->` block in the root `CLAUDE.md`
  documenting a "KnowHow" design system (42 components + 5 engagement blocks).
- `_synthesisui/` — the theme assets: `tokens.css`, `theme.css`, `shadcn.css`, `GUIDE.md`,
  `design-system.json`, `philosophy.md`, per-version copies under `ds/knowhow/v3/`.

## Has one real consumer now: the marketing site

`_synthesisui/config.json` records the assumptions the init command made about this project:

```json
{ "target": "next", "pagesDir": "app", "componentsDir": "packages/ui/src/components", "styles": "tailwind" }
```

`knowhow`'s backend (`apps/server` and every `packages/*` module) is fully implemented, including
`packages/wiki`'s human-facing surface — but that surface deliberately does **not** use
SynthesisUI, React, or `packages/ui`. `packages/wiki/src/adapters/http/display.ts` is a
hand-rolled, framework-free Markdown-subset-to-HTML renderer with inline `<style>`, chosen
explicitly for simplicity (its own header comment: *"Server-rendered templates, no client-side
framework"*) — a deliberate design choice, never a placeholder waiting to be upgraded to this
design system. See `docs/adr/0003-ui-component-library-package.md`'s correction for the full
story.

The marketing site (`docs/adr/0002-marketing-site-separate-from-wiki.md`), however, is now built
and *is* themed by SynthesisUI — see "The marketing landing page" below.

## Update: Storybook workshop in `packages/ui`

The component manifest is no longer purely dormant. `packages/ui` (`@knowhow/ui`) is a new
package — a shared component library, not a domain module — that runs `synthesisui component
knowhow <name>` for every entry in the manifest above (all 42 components + 5 engagement blocks)
and hosts a Storybook workshop over the result. `_synthesisui/config.json`'s `componentsDir` now
points at `packages/ui/src/components`, so `synthesisui component`/`synthesisui upgrade` land
directly there.

`packages/ui` was a workshop with no consumer at first, but the marketing landing page (below)
now imports its `Button`/`Badge`/`Card`/`Stat`/`Avatar` components directly rather than using the
raw `.ds-*` recipe classes the `synthesisui template` output originally shipped with — see
"Decomposing the generated page" below for how and why. The wiki's display app, per above, still
uses neither.

**Why `packages/ui` and not a domain module.** Every other `packages/*` package follows the
`domain/app/adapters` shape (`docs/rules/architecture.md`) and is registered in
`tools/module-graph.json`, root `tsconfig.json`'s project references, and the
`dependency-cruiser` scan. `packages/ui` is pure presentation — no domain logic, no ports — and
is the first code in this repo to use JSX/DOM/browser tooling (React, Vite, Tailwind, Storybook),
none of which fit the backend's NodeNext-only `tsconfig.base.json`. It is deliberately carved out
of all of that: its own tsconfig (not extending the base, not `composite`), excluded from root
`tsconfig.json` references (so `pnpm typecheck`/`tsc -b` never touches it) and from
`.dependency-cruiser.cjs`'s scan. The backend is kept from depending on it not by a lint rule but
structurally: no backend `package.json` declares `@knowhow/ui`, and pnpm's workspace isolation
means it simply isn't resolvable from backend code without that declaration. See
`docs/adr/0003-ui-component-library-package.md` for the full rationale.

**Layout:**

```
packages/ui/
  .storybook/
    main.ts       Storybook + Vite + Tailwind v4 plugin wiring
    preview.tsx    global data-ds="knowhow" / data-scheme decorator + styles.css import
  src/
    styles.css     tailwindcss + _synthesisui/ds/knowhow/{tokens,theme}.css imports
    components/
      <name>/
        <name>.tsx          CLI-materialized — do not hand-edit; re-run `synthesisui component
                             knowhow <name>` (or `synthesisui upgrade knowhow`) to update
        <name>.stories.tsx  hand-written Storybook stories, one default + one per documented
                             variant
        index.ts             barrel re-export
```

**Running it:** `pnpm --filter @knowhow/ui storybook` (dev) or
`pnpm --filter @knowhow/ui build-storybook` (static build, used for CI/verification).
`pnpm --filter @knowhow/ui typecheck` type-checks the package in isolation from the backend.

**Known upstream quirk:** `PaginationItem`'s generated recipe includes `disabled:[opacity:0.4]`
Tailwind variants, but the component renders a `<div>`, so the native `:disabled` pseudo-class
never applies. Not something to hand-fix in the generated file (CLI-managed) — worth raising with
SynthesisUI if the div-based recipe is intentional, since the disabled styling is currently dead
CSS.

## The marketing landing page (`packages/marketing`)

Built via `npx synthesisui template knowhow landing --out packages/marketing/app/page.tsx` — the
"knowhow" design system's `landing` layout template (`design-system.json`'s `layouts.landing`:
*"nav, split hero with art, logo strip, features, product sections, metrics, testimonial, CTA and
footer"*). This is a different CLI command from `packages/ui`'s `synthesisui component` —
`template` materializes a **whole page** (self-contained JSX + a scoped `landing.css`), not
individual components. As generated, it didn't import from `packages/ui` at all — see
"Decomposing the generated page" below for why that needed fixing.

**Placement quirk (worth knowing before re-running this):** `synthesisui template ... --out
<path>` mishandles an *absolute* `--out` path — it silently reconstructs the absolute path as a
relative one under the current directory instead of erroring, which on this run recreated an
entire spurious directory tree inside the repo. Always pass `--out` as a path relative to the
repo root (e.g. `packages/marketing/app/page.tsx`), and check `git status` / `find` afterward for
anything written somewhere unexpected.

**What the generated output needed fixing up (matches the CLI's own "Next steps" hints):**
- Icon placeholders (`{/* icon "star" - render your icon component */}` etc.) are left as
  comments, not real components — replaced with the matching `lucide-react` icons (already a
  `packages/ui` dependency; `TrendingUp`, `BarChart`, `LayoutDashboard`, `Check`, `Star`, `Globe`,
  `Mail`, `Zap` here).
- Image placeholders (`ds-media-slot` divs) are deliberately left as staged, styled empty slots
  per `landing.css`'s own comment — not a bug, swap for real assets later.
- Copy ("Acme", "Sign in", etc.) is generic template placeholder text, left as-is — a content
  decision for whoever writes the real marketing copy, not a mechanical fix.

**Package setup** (isolated from the backend build the same way as `packages/ui` — see
`docs/adr/0003`'s pattern, now also covering `packages/marketing`; own tsconfig, excluded from
root `tsconfig.json` references and `.dependency-cruiser.cjs`'s scan):
- `next.config.ts` — `output: "export"` (static export, per `docs/adr/0002`), plus an explicit
  `turbopack.root` pointing at the pnpm-workspace root — needed because an unrelated
  `package-lock.json` sitting in `$HOME` (outside this repo) makes Turbopack's root
  auto-detection pick the wrong directory otherwise.
- `typescript` had to be pinned to `^5.9.3` (matching `packages/ui`) — `pnpm add -D typescript`
  resolved a `^7.x` pre-release by default, which Next.js's build-time typechecking can't use
  ("TypeScript 7.0.2 does not provide the compiler API required by Next.js").
- `app/layout.tsx` wraps `<body>` in `data-ds="knowhow"`; `app/globals.css` imports
  `tailwindcss` + the stable `_synthesisui/ds/knowhow/{tokens,theme}.css` entrypoints, same order
  as `packages/ui/src/styles.css`.

**Running it:** `pnpm --filter @knowhow/marketing build` (static export to `packages/marketing/out/`)
or `pnpm --filter @knowhow/marketing dev`. `pnpm --filter @knowhow/marketing typecheck` type-checks
in isolation from the backend — both verified passing, along with root `pnpm typecheck` and
`pnpm lint:boundary` staying unaffected.

**Wired into `apps/server`'s composition root**, per `docs/adr/0002`: `bootstrap/marketing-server.ts`
is a plain `node:http` static-file server (index resolution, Next's `<path>.html` fallback for
non-root routes, path-traversal defense, a `404.html` fallback) reading `packages/marketing/out`
at runtime — no import of `packages/marketing`'s source, only its pre-built output. It runs as its
own dedicated listener (`MARKETING_HTTP_PORT`, default `3620`), the exact same one-server-per-concern
pattern `mcp-server/` (3600) and `wiki/` (3610) already use — `apps/server` has never mounted
multiple concerns on one shared HTTP app. Covered by
`apps/server/src/__tests__/marketing-server.test.ts` (the path-resolution logic, including the
traversal defense — tested directly since an HTTP client normalizes a literal `..` away before it
would ever reach the server) and `marketing-server.integration.test.ts` (a real socket, real
filesystem, the one integration test this adapter owns per `docs/rules/rule-testing.md` rule 7).

### Decomposing the generated page

The first pass just swapped placeholders (icons, copy) and shipped `synthesisui template`'s
output as one 250-line `page.tsx` — a single flat function using raw `.ds-*` recipe classes
(`<button className="ds-button">`, `<div className="ds-badge">`, `<div className="ds-card">`,
`<div className="ds-stat">`/`.ds-stat-value`/`.ds-stat-label`, `<div className="ds-avatar">`)
instead of `packages/ui`'s actual `Button`/`Badge`/`Card`/`Stat`/`Avatar` components — despite
those being the entire reason `packages/ui` exists (`docs/adr/0003`). The generated file's own
header comment says *"split into components"* as a refinement step; that step was skipped in the
first pass and had to be caught and fixed afterward, not treated as an intentional design choice
(an earlier revision of this doc incorrectly framed it that way).

**A real blocker surfaced doing this: `@knowhow/ui` had no package entry point.** No `main`,
`types`, or `exports` field, no root barrel — `import { Button } from "@knowhow/ui"` could not
resolve at all (`packages/ui` had only ever been consumed via deep relative imports inside its
own Storybook config). Fixed by adding `packages/ui/src/index.ts` (a barrel re-exporting all 47
component directories) and a proper `exports` map in `packages/ui/package.json`, matching the
`main`/`types`/`exports` convention every other `packages/*` package already uses (e.g.
`packages/wiki/package.json`).

**The decomposition itself:** `packages/marketing/app/page.tsx` is now a thin composition of ten
section components under `packages/marketing/components/landing/` (`Nav`, `Hero`, `LogoStrip`,
`FeatureGrid`, `Workflow`, `Quality`, `Stats`, `Testimonial`, `Cta`, `Footer`), each importing the
matching `@knowhow/ui` component instead of a raw recipe class. Repeated shapes (3 feature cards,
6 checklist items across two sections, 3 stat blocks, 5 stars, 3 footer columns) are extracted
into their own small components (`FeatureCard`, `ChecklistItem`, `FooterColumn`) and rendered by
mapping over a data array, rather than hand-duplicated JSX per instance — checked against
`landing.css` first to confirm each repeated instance's positional class (e.g.
`.ds-l-knowhow-landing-1-0-2-1-0-0` vs. `-1-1-0` vs. `-1-2-0`) carries byte-identical CSS before
collapsing them to one shared className, so nothing changed visually.

**Verifying this actually took effect**, not just that the page still renders: after the
decomposition, the built output (`packages/marketing/out/index.html`) contains **zero** literal
`ds-button`/`ds-badge` class strings, and does contain the Tailwind-utility class fragment from
`Button.tsx`'s generated `BASE` string — confirming the real components rendered, not just that
the page happened to still compile.

## Where frontends go in this repo: not `apps/`

It's tempting to assume a new landing/frontend page belongs under `apps/`, since the root
`CLAUDE.md` says "`apps/` holds every deployable process." That assumption is wrong for both of
this repo's frontends, for the same underlying reason: `spec-modules.md`'s "modular-monolith bet"
keeps everything as one deployable until there's a concrete reason to split it out, and `apps/`
only grows when a genuinely new *process*/composition root is needed — a new UI surface inside
the existing deployable is not that.

- **The wiki's UI** lives at `packages/wiki/src/adapters/http` (`display.ts`), mounted at `/wiki`
  inside `apps/server`. `docs/specs/spec-wiki.md:133` states this directly: *"`wiki/` is a new
  module inside knowhow's single deployable, a sibling of `search/` and `mcp-server/`."* It does
  not use SynthesisUI (see above).
- **The marketing site**, per the revised `docs/adr/0002-marketing-site-separate-from-wiki.md`,
  lives at `packages/marketing` (see "The marketing landing page" above) and will be mounted
  inside `apps/server` (not a new `apps/` entry) — the same "separate module, same deployable"
  pattern `packages/ui` itself already follows. It's the actual SynthesisUI-themed consumer.

`apps/server` remains the only entry under `apps/`; no spec or ADR plans a second deployable for
either frontend.
