# Self-Hosted Distribution & Packaging — Technical PRD

Note: citations of `plan-workstream-*` below name delivery plans that were removed from `docs/plans/` (commit 82fb286); their content is mirrored in this document and in the specs (the former `docs/roadmap.md` was removed 2026-10-17; its last text is `git show 63216c2:knowhow/docs/roadmap.md`).

**Status: decided.** This spec fixes how knowhow is packaged and distributed as self-hosted
software: what actually ships in the image, and why. knowhow is free and has no license keys or
runtime license checks; the only restriction is the legal text in `LICENSE`.

## Problem

The system today is built only as an internally-run service: one deployable (`apps/server`),
env vars sourced from Doppler, images pushed (once wired up) to a registry only this team
consumes. Distributing it as self-hosted software raises a problem neither the codebase nor any spec
previously answered: **what actually ships.** The `Dockerfile`'s runtime stage used to do
`COPY --from=build /repo .` — the entire monorepo, every package's raw TypeScript source,
tests, and docs, landing in the image that would ship to a customer. Even a fixed version that
copied only `tsc`'s compiled `dist/` output wouldn't meaningfully help: TypeScript-compiled JS
keeps names, structure, and comments intact unless deliberately bundled and minified.

## Decisions

### 1. Distribution — DECIDED: bundled, minified images only; no source ships

The runtime Docker image contains a single minified JS bundle per `apps/*` deployable (produced
by bundling `apps/server`'s first-party workspace code — itself plus every `@knowhow/*`
`packages/*` dependency it pulls in — into one artifact) plus the pruned production
`node_modules` for genuine third-party dependencies the bundle leaves external (e.g. `pg`,
`@xenova/transformers` — packages carrying native/WASM binaries that bundling would only make
fragile). No raw `.ts` source, no per-package `dist/` trees, no tests, no markdown docs, and no
sourcemaps are present in the shipped image. This has been implemented directly against
`Dockerfile` (and the bundling step it requires).

There is one image; no build variants.

**Alternatives considered:**
- *Ship raw `tsc` output (`dist/*.js` per package), un-bundled.* Rejected — trivially readable,
  and the package/module boundary structure ships 1:1 with it, handing a competitor the same
  architecture map this document uses internally.
- *V8 bytecode compilation (`bytenode`) or a Node Single Executable Application.* Rejected —
  bytecode is tied to a specific Node/V8 build (breaks on the customer's own Node upgrade path),
  loses source-mapped stack traces for our own field debugging, and a determined actor can still
  work through it. The marginal protection over minification doesn't justify the operational
  fragility. The terms of use are a legal matter (`LICENSE`), not something code obfuscation
  enforces; minification is not a claim of real protection.
- *Registry access control (private/gated pull credentials).* Not decided here — see Open
  questions.
  A gated registry would be a distribution-channel choice, not a security dependency.

## Required amendments to other specs — APPLIED

1. **`docs/documentation_index.md`** — added a row for this spec, updated the system overview,
   and added a row to the subsystem summary table.

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | What ships to a self-host customer? | Bundled, minified images only — no source, no sourcemaps, no bytecode (Decision 1) |
| 2 | How many image variants? | One. There are no build variants |
| 3 | Is there an evaluation image? | **Amended (2026-12-25).** A separate, clearly labelled DEMO image (`Dockerfile.demo`, `docker/demo/`, `just demo`) layers Postgres and Caddy over the unchanged production image, in one container, for trying knowhow in minutes. It is not a shipped variant or a supported deployment: enrichment off, throwaway credentials, loopback-only publish (`docker/demo/run.sh` refuses a non-loopback host; the server itself still listens on all interfaces inside the container), refuses to start without `KNOWHOW_DEMO_ACK=1`. The production `Dockerfile` carries nothing of it (guarded by `tools/demo-entrypoint.test.ts`), so Decision 1 still holds for the shipped image |

## Open questions

- **Registry distribution channel.** Whether images are pulled from a public registry or a
  gated/private registry requiring pull credentials is a distribution-channel decision —
  deferred.

## Non-goals

- **License verification and enforcement** — there is none at runtime.
- **Purchase/checkout flows** — there is nothing to buy in the product.
- **Drafting license text** — `LICENSE` is a legal artifact, not authored here.
- **Registry access control** — see Open questions; not decided here.
