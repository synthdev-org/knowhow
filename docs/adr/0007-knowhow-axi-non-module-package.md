# 0007. `packages/knowhow-axi`: a non-module client package, layering enforced locally, not by `lint:boundary`

## Status

Accepted

## Context

`docs/specs/spec-knowhow-axi.md` specs a standalone CLI, `knowhow-axi`, that talks to an existing
`mcp-server/` deployment over its MCP HTTP transport — the same tool surface any other MCP client
already calls. It ships as its own npm package with its own `bin` entry, built and published
independently of `apps/server`. That raises the same question `docs/adr/0002`, `docs/adr/0003`,
and `docs/adr/0005` already answered for `packages/marketing`, `packages/ui`, and `packages/admin`:
what kind of package is a real, non-backend TypeScript deliverable in a `spec-modules.md`-shaped
monorepo, and does it need to join the module graph.

`knowhow-axi` differs from those three precedents in one load-bearing way. All three are
presentation-only: `packages/marketing` is a static Next.js export with no business logic behind
its adapter (`docs/adr/0002`'s Decision: "it has no domain/app layer... because it has no business
logic to speak of"); `packages/ui` is a component library with no domain concept to bound at all
(`docs/adr/0003`); `packages/admin` "has no domain/app layer of its own... every mutation and query
it performs is a call to an existing, already-specced port" (`docs/adr/0005`'s Decision).
`knowhow-axi` is not that shape. It genuinely has client-side business logic worth keeping honest:
mapping `mcp-server/`'s raw and TOON-encoded wire responses into AXI-oriented terminal rendering
(`spec-knowhow-axi.md` requirements 1–5), mapping transport/HTTP failures into a typed error
hierarchy and stable exit codes (requirement 6), and resolving ambient session config
(`--mcp-url`/`KNOWHOW_MCP_URL`, credentials, timeouts) before ever touching the network. A
domain/app/adapters split over that logic is not ceremony for ceremony's sake — per
`docs/rules/architecture.md`'s own test ("could this be swapped or extended later without a
rewrite? ... define the boundary now"), the rendering and error-mapping rules here are exactly the
kind of thing that must stay swappable (new tools, new response shapes, a v2 wire contract) without
a rewrite. So unlike `marketing`/`ui`/`admin`, this package keeps its internal `domain/app/adapters`
layering (`domain/exit-codes.ts`, `domain/config.ts`, `domain/no-adapter-imports.test.ts`;
`app/search-command.ts`/`fetch-command.ts`/`related-command.ts`; `adapters/mcp-client.ts`) even
though it sits outside `spec-modules.md`'s module graph.

That in turn raises a second question the three prior ADRs didn't have to answer: if it keeps real
layering, does the shared `lint:boundary` tool (`.dependency-cruiser.cjs` +
`tools/boundary-lint-rules.cjs`) enforce it the way it enforces every `spec-modules.md` module's
domain→adapters direction? Checked against the tool's actual rule construction: its `forbidden`
rules are built only for packages that are keys in `tools/module-graph.json`, plus `apps/server`
(`tools/boundary-lint-rules.cjs`). `knowhow-axi` is in neither. So even leaving it off
`.dependency-cruiser.cjs`'s `path` exclude pattern (unlike `ui`/`marketing`/`admin`, which are
excluded there because they don't compile under `tsconfig.base.json` at all — see that file's own
comment citing ADRs 0002/0003/0005) would not, by itself, cause `lint:boundary` to check this
package's `domain/` → `adapters/` direction. No rule targets it either way.

## Decision

**`packages/knowhow-axi` is a new non-module client package**, carved out of the backend build the
same way `packages/marketing`/`packages/ui`/`packages/admin` are (`docs/adr/0002`/`0003`/`0005`,
applied a fourth time for the same reason: pure glue/presentation code with a different runtime
target than the backend's `tsconfig.base.json` assumes) — **with one deliberate difference in how
its internal layering is enforced**, because unlike those three it has real internal layering to
enforce:

- Its own `tsconfig.json` — standalone compiler options (`target: ES2022`, `module`/
  `moduleResolution: NodeNext`, `strict: true`, `noEmit: false`, since Phase 5's single-file-binary
  bundling needs real `tsc` output), not extending `tsconfig.base.json`, not `composite`. Not added
  to root `tsconfig.json`'s `references` array — same carve-out `marketing`/`admin` already use.
- Not registered in `tools/module-graph.json`. It has no port into any `spec-modules.md` module and
  no place in that graph — same reasoning `docs/adr/0002` already gave for `packages/marketing`.
- **Not added to `.dependency-cruiser.cjs`'s exclude pattern.** `marketing`/`ui`/`admin` are
  excluded there because they don't compile under the backend's `tsconfig.base.json` at all, so
  dependency-cruiser's own module resolution would error trying to parse them otherwise. That
  reason doesn't disqualify `knowhow-axi` from the exclude list — the actual reason it's left off
  is that being excluded or not makes no observed difference here: `tools/boundary-lint-rules.cjs`
  only builds `forbidden` rules for packages that are `tools/module-graph.json` keys plus
  `apps/server`, and `knowhow-axi` is neither, so `lint:boundary` was never going to check its
  `domain/`→`adapters/` direction whether excluded or not. Leaving it off the exclude list, rather
  than adding it defensively, keeps that pattern's comment (which already cites ADRs 0002/0003/0005
  by name) accurate about which packages it actually protects, instead of implying a fourth
  protected-but-unlayered package that isn't the case.
- **Its own domain→adapters layering is enforced by a package-local static-import test instead**:
  `packages/knowhow-axi/src/domain/no-adapter-imports.test.ts` reads every file under `src/domain/`
  and asserts none imports from `../adapters/` or from `@modelcontextprotocol/sdk`/
  `@toon-format/toon` directly — the same "assert an import graph directly" pattern
  `tools/boundary-lint-fixture/check-tripwire.ts` already establishes elsewhere in this repo for a
  check with no other enforcement path, and the cheapest layer that can actually verify the claim
  (`docs/rules/rule-testing.md` rule 9). This is a real, unit-tested mechanism, not an aspiration —
  it is proven against a deliberately-broken fixture that a `domain/` file importing from
  `../adapters/` does fail the check, so the test doesn't just vacuously pass by finding nothing to
  flag.
- Depends on `packages/mcp-server/`'s MCP endpoint **over the network only** — the same
  no-in-process-dependency-edge relationship `docs/adr/0002`/`0003`/`0005`'s packages have to the
  rest of the system, just via a different transport (HTTP/MCP instead of a browser `fetch` against
  `accounts/adapters/http`). No `tools/module-graph.json` edge encodes this dependency, same
  "backend isolation is structural, not lint-enforced" property `docs/adr/0003`'s Consequences
  already accepted for `packages/marketing`'s dependency on `packages/ui`. Changing
  `mcp-server/`'s wire contract in a breaking way is a breaking change to `knowhow-axi`, tracked
  by `spec-knowhow-axi.md`'s Rollout NFR (new tool name per `spec-mcp-server.md`'s versioning rule,
  `knowhow-axi` release notes stating which `mcp-server/` tool version(s) a release targets) rather
  than by any lint or graph edge.
- Ships as its own published artifact with its own `bin` entry (`knowhow-axi`), **not** inside the
  `apps/server` deployable — the one structural difference from `marketing`/`ui`/`admin`, which all
  ship as routes/bundles served by `apps/server`'s composition root. `knowhow-axi` has no route to
  serve; it is installed and run by an end user or agent against wherever `mcp-server/` is deployed,
  so there is nothing for `apps/server` to mount.
- `packages/content-preview/` (Phase 1's other new leaf, extracted from
  `packages/mcp-server/src/domain/content-preview.ts` so both `mcp-server/` and `knowhow-axi` can
  share the same truncation logic) does **not** get its own ADR — it follows
  `crypto`/`net-guards`/`lazy-load`/`framing`'s own established precedent of no individual ADR per
  non-module leaf, per `docs/rules/architecture.md`'s "skip ceremony for a plain function with no
  plausible second backing technology."

## Consequences

- `packages/knowhow-axi` becomes a fifth entry in the growing list of packages excluded from the
  backend `tsconfig.json`'s composite build graph, alongside `marketing`/`ui`/`admin` — but the
  first one that is *not* also excluded from `.dependency-cruiser.cjs`'s scan, since dependency-
  cruiser's own module-graph-membership check already leaves it untouched without needing the
  exclude pattern's help.
- `knowhow-axi`'s domain/app/adapters boundary is real but privately enforced: a reviewer or future
  maintainer must know to look at `no-adapter-imports.test.ts`, not at a green `pnpm lint:boundary`
  run, to know the layering held. `pnpm typecheck`/`pnpm test:unit` including this package's own
  suite is what CI actually gates on for it (`spec-knowhow-axi.md` Phase 1 acceptance criteria).
- If `tools/boundary-lint-rules.cjs` is later extended to build rules from an additional
  registration surface (not just `module-graph.json` keys plus `apps/server`), that would be a
  natural point to fold `knowhow-axi` into shared tooling and retire its package-local test — not
  required now, and not a reason to add it to `module-graph.json` preemptively today, since doing so
  would pull it into `spec-modules.md`'s module graph it deliberately isn't part of.
- No new entry appears under `apps/`. `knowhow-axi` is a separate published npm package/binary, the
  first `packages/*` non-module carve-out that ships as its own artifact rather than as a route
  inside `apps/server` — a genuinely different deployment shape from `marketing`/`ui`/`admin`, which
  this ADR records explicitly rather than silently reusing their "mounted inside `apps/server`"
  framing where it wouldn't actually apply.
- Build/publish machinery (Phase 5's single-file-binary bundling, its own publish pipeline) is new
  and separate from `apps/server`'s Docker image build and from `packages/marketing`/`packages/
  admin`'s static-asset build steps — it produces an installable CLI artifact, not a web bundle
  served by the composition root.

## Amendment (2026-12-23, `spec-agent-notes.md`)

`docs/specs/spec-agent-notes.md` (see its "Required amendments to other specs" and
`docs/plans/plan-agent-notes.md` Phase 0) changes three statements this ADR and
`spec-knowhow-axi.md` rest on. This is an amendment, not a new ADR; the spec calls for none.
The decision (non-module package, layering enforced locally) is unchanged, and `knowhow-axi`
still stays outside `module-graph.json`.

- **Not read-only any more.** `knowhow-axi` gains `remember`, `forget` and `notes`, so
  `spec-knowhow-axi.md`'s R0.5 and its "no mutation" non-goal are amended for these commands.
- **A second endpoint and credential.** The new commands call the `agent-notes` HTTP endpoint
  (its own listener) with an `agent_note_key`, not only the `mcp-server` URL. The Security NFR
  "Authorization only to the mcp-server URL" and the "MCP client only" statement are amended
  accordingly. `knowhow-axi` still has no in-process dependency edge into any module.
- **Errors and flags.** For the new commands the structured error goes to stdout, with a one-line
  `knowhow-axi: <CODE>: <msg>` on stderr (amends R6.1; read commands are unchanged); R6.5 is
  amended to match; `search` gains `--repo`.
