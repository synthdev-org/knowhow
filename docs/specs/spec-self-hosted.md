# Self-Hosted Distribution & Packaging — Technical PRD

Note: citations of `plan-workstream-*` below name delivery plans that were removed from `docs/plans/` (commit 82fb286); their content is mirrored in this document and in the specs (the former `docs/roadmap.md` was removed 2026-10-17; its last text is `git show 63216c2:knowhow/docs/roadmap.md`).

**Status: decided.** This spec fixes how knowhow is packaged and distributed as self-hosted,
commercially licensed software: what actually ships in the image, and why. It does **not**
define license verification or enforcement — that is `spec-licensing.md`'s `licensing/` module,
which this spec composes with but does not depend on architecturally for the *verification/
enforcement logic itself* (the licensing mechanism works the same regardless of how the image
reached the customer). One narrow build-time dependency was added 2026-08-04 (Decision 1's two
build variants, below) — see "Problem."

## Problem

The system today is built only as an internally-run service: one deployable (`apps/server`),
env vars sourced from Doppler, images pushed (once wired up) to a registry only this team
consumes. Selling it as self-hosted software raises a problem neither the codebase nor any spec
previously answered: **what actually ships.** The `Dockerfile`'s runtime stage used to do
`COPY --from=build /repo .` — the entire monorepo, every package's raw TypeScript source,
tests, and docs, landing in the image that would ship to a customer. Even a fixed version that
copied only `tsc`'s compiled `dist/` output wouldn't meaningfully help: TypeScript-compiled JS
keeps names, structure, and comments intact unless deliberately bundled and minified.

This spec decides what actually ships (Decision 1). `spec-licensing.md` decides what stops
someone running it without paying — a separate concern, on a separate lifecycle (packaging
changes when the build tooling changes; licensing changes when the entitlement policy changes),
which is why the two are no longer one document. One narrow, explicit dependency was added by
`spec-licensing.md`'s 2026-08-04 security-review amendments: Decision 1 below now describes two
build variants rather than one, because `LICENSING_MODE` needed the same build-time-constant
protection already given to that spec's embedded key set and phone-home endpoint.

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

**2026-10-16 amendment (ingest dedup, `plan-workstream-7` D16):** after bundling and variant
selection the Dockerfile build stage runs `tools/write-build-id.mjs`, which writes
`dist/bundle/build-id` (sha256 over the sorted path+sha256 list of every other bundle file); the
runtime reads it once at startup as the image-derived build identity folded into the ingest-dedup
fingerprint (`spec-indexing.md` "Ingest dedup"). Nothing is set by a human; the file is one small
hash, not source.

**2026-08-04 amendment — two build variants, not one.** `apps/server`'s bundle is now produced in
two flavors from the same bundling step: a **managed-mode build**, used only for the team's own
SaaS deployment and never distributed to a customer, which is the single-image build described
above unchanged; and a **self-hosted build**, the one that actually ships, which additionally
hardcodes `licensing/`'s `LICENSING_MODE` to `'self_hosted'` at the same composition-root
constructor-injection seam that already bakes in `spec-licensing.md` Decision 1's public key set,
and excludes `ManagedTenantSource`/`PostgresTenantLicenseStore`/the `licensing.tenant_state`
schema from the bundle entirely (not merely unreachable by configuration — absent). This closes a
gap identified by `spec-licensing.md`'s own security review: `LICENSING_MODE` was previously an
ordinary environment variable, which — since one bundle contained both `LicenseSource`
implementations — meant a self-hosted operator could set `LICENSING_MODE=managed` and land on
`ManagedTenantSource`'s "no row = valid" default with zero further effort. Two build variants
from one bundling pipeline is a build-config difference (which entry points/modules get
tree-shaken in), not a maintenance fork of the source tree.

**Alternatives considered:**
- *Ship raw `tsc` output (`dist/*.js` per package), un-bundled.* Rejected — trivially readable,
  and the package/module boundary structure ships 1:1 with it, handing a competitor the same
  architecture map this document uses internally.
- *V8 bytecode compilation (`bytenode`) or a Node Single Executable Application.* Rejected —
  bytecode is tied to a specific Node/V8 build (breaks on the customer's own Node upgrade path),
  loses source-mapped stack traces for our own field debugging, and a determined actor can still
  work through it. The marginal protection over minification doesn't justify the operational
  fragility. Per the product decision this spec records: **the real enforcement boundary is the
  license/EULA terms (no-reverse-engineering, no-redistribution — a legal artifact, not a
  technical one), not code obfuscation.** Minification is a floor-raising courtesy, not a claim
  of real protection.
- *Registry access control (private/gated pull credentials).* Not decided here — see Open
  questions. Enforcement of who may actually *use* a running instance is entirely
  `spec-licensing.md`'s runtime mechanism, so a gated registry is a distribution-channel choice,
  not a security dependency of either spec.

## Required amendments to other specs — APPLIED

1. **`docs/documentation_index.md`** — added a row for this spec, updated the system overview,
   and added a row to the subsystem summary table.

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | What ships to a self-host customer? | Bundled, minified images only — no source, no sourcemaps, no bytecode (Decision 1) |
| 2 | Is the self-hosted image identical to the managed-mode build? | No — two build variants from one bundling pipeline; the self-hosted variant hardcodes `LICENSING_MODE='self_hosted'` and excludes managed-mode's `LicenseSource` implementation entirely (Decision 1, 2026-08-04 amendment, following `spec-licensing.md`'s security review) |

## Open questions

- **Registry distribution channel.** Whether images are pulled from a public registry (with all
  enforcement happening at runtime, per `spec-licensing.md`) or a gated/private registry
  requiring customer-specific pull credentials is a distribution-channel decision, not a
  security dependency of either spec — deferred.

## Non-goals

- **License verification and enforcement** — see `spec-licensing.md`.
- **The commercial purchase/checkout flow** (pricing page, payment processing, invoicing) —
  entirely out of scope of both this spec and `spec-licensing.md`.
- **Drafting the EULA/license-agreement text** (no-reverse-engineering, no-redistribution,
  audit-rights clauses) — a legal artifact referenced by Decision 1's "real enforcement
  boundary" note but not authored here.
- **Registry access control** — see Open questions; not decided here.
