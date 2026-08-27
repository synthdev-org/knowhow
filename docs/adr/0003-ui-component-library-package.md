# 0003. `packages/ui`: a non-domain-module presentation package

## Status

Accepted

## Context

`knowhow` is a backend-only pnpm-workspace TypeScript monorepo. Every existing package under
`packages/*` is a domain module: it follows the `domain/app/adapters` shape mandated by
`docs/rules/architecture.md`, is registered in `tools/module-graph.json` (the single source of
truth for allowed cross-module dependencies), participates in root `tsconfig.json`'s project
references (so `pnpm typecheck` / `tsc -b` covers it), and is scanned by
`.dependency-cruiser.cjs`'s boundary lint. The root `tsconfig.base.json` every package extends is
NodeNext-only — no `jsx`, no DOM lib — because nothing in the repo has ever needed a browser
target.

The SynthesisUI design system (`_synthesisui/`, see `docs/synthesisui.md`) was initialized
against this repo ahead of any real frontend existing, and its `config.json` is set to
`target: next, styles: tailwind` — meaning `synthesisui component <slug> <name>` materializes
each design-system component as a typed **React `.tsx`** file using Tailwind utility classes. A
Storybook workshop was wanted to develop and preview these components in isolation, ahead of a
real consumer being built.

**Correction (post-implementation):** the wiki's own display app has since been built
(`packages/wiki/src/adapters/http/display.ts`) and deliberately does **not** use React or this
component library — it's a minimal, hand-rolled Markdown-subset-to-HTML renderer, per its own
header comment: *"Server-rendered templates, no client-side framework (task brief: 'this can be
simple')"*, and even a future production-grade upgrade is described there as reaching for "a real
Markdown library," not a UI framework. So `packages/ui` has no consumer inside the wiki, now or
apparently ever. Its one real prospective consumer is the marketing site
(`docs/adr/0002-marketing-site-separate-from-wiki.md`), which — like `packages/ui` itself — ships
inside the existing single deployable rather than a separate one.

This is a domain mismatch on every axis the existing package shape assumes:

- **No domain logic.** A component library has no entities, no use cases, no ports — the
  `domain/app/adapters` split doesn't apply.
- **No place in the module graph.** `tools/module-graph.json` encodes `spec-modules.md`'s
  dependency graph for the knowledge-base system (`indexing`, `search`, `wiki`, etc.). A UI
  component library isn't part of that system at all — it has no allowed-dependency list to
  declare.
- **Incompatible compiler target.** React/JSX/DOM code cannot type-check under the backend's
  NodeNext-only `tsconfig.base.json` (no `jsx`, no `lib: DOM`), and forcing the base to
  accommodate it would affect every real backend module.
- **New toolchain entirely.** Storybook, Vite, Tailwind, and React are the first browser/UI
  tooling this repo has ever needed. None of it belongs in the backend's build, test, or lint
  pipeline.

## Decision

`packages/ui` (`@knowhow/ui`) is a new kind of package in this repo: a presentation-only
component library, explicitly **not** a domain module, and explicitly **not** subject to the
domain/app/adapters shape or the module-graph boundary rules.

Concretely:

- It has its own `tsconfig.json` — not extending `tsconfig.base.json`, not `composite` — with
  `jsx: "react-jsx"` and DOM libs enabled.
- It is **not** added to root `tsconfig.json`'s `references`, so `pnpm typecheck` / `tsc -b`
  never touches it. It type-checks independently via `pnpm --filter @knowhow/ui typecheck`.
- It is **not** added to `tools/module-graph.json` — it has no allowed-dependency list because
  it isn't part of that graph.
- It is excluded from `.dependency-cruiser.cjs`'s scan (`options.exclude`), so `pnpm
  lint:boundary` doesn't attempt to hold it to rules built for domain modules.
- Backend isolation from it is enforced structurally, not by a lint rule: no backend
  `package.json` (`apps/server` or any `packages/*` domain module) declares `@knowhow/ui` as a
  dependency, and pnpm's workspace-isolated `node_modules` means the import simply doesn't
  resolve without that declaration. Adding it would be a visible, reviewable change to a
  `package.json`, which is enough friction for a decision this consequential (pulling
  React/DOM into a headless backend process).

## Consequences

- `packages/*` no longer means "domain module following the standard shape" universally —
  `packages/ui` is a deliberate, documented exception. Anyone adding a new `packages/*` entry
  should check whether it's a domain module (follow `docs/rules/architecture.md`'s shape, add it
  to `tools/module-graph.json`) or a presentation/tooling package like this one (carve it out the
  same way).
- The backend's build, typecheck, and boundary-lint pipelines stay exactly as strict and
  NodeNext-only as before — `packages/ui`'s existence has zero effect on them, verified by
  `pnpm typecheck` and `pnpm lint:boundary` both passing unchanged with `packages/ui` present.
- `packages/ui` is free to evolve its own toolchain (Storybook, Vite, Tailwind version bumps,
  React version) independently of the backend's dependency versions, since they share no build
  step.
- The marketing site (`docs/adr/0002`) is `packages/ui`'s one real prospective consumer — see the
  correction above. It needs its own frontend build tooling (Next.js static export) to consume a
  React component library; this ADR does not decide that build's details, only that the component
  library itself is `packages/ui`.
- If a genuine cross-cutting need arises later (e.g. the backend needs to render an email
  template using these components), that should be re-evaluated explicitly rather than quietly
  adding `@knowhow/ui` as a backend dependency — see "designing for extraction" in
  `docs/rules/architecture.md` for the general principle this mirrors.
