// TOON response encoding (docs/plans/plan-deliver-axi-cli.md Phase 2;
// docs/specs/spec-knowhow-axi.md R1.1-R1.4). **`adapters/`, not `domain/`**
// — this file wraps the `@toon-format/toon` vendor SDK, and architecture
// rule 2 is explicit that "domain logic must not import infrastructure ...
// vendor SDKs". `packages/mcp-server/src/adapters/toon-encoding.ts` is this
// repo's own precedent for exactly this kind of isolation — this file plays
// the same role for `knowhow-axi`'s one TOON dependency, isolated so every
// other file in this package (`domain/render-format.ts` in particular) stays
// free of it.
//
// Deliberately NO `TOON_MAX_INPUT_CHARS` size cap, unlike
// `packages/mcp-server/src/adapters/toon-encoding.ts`. That cap exists there
// as defense-in-depth for a single shared Node process serving every
// tenant's concurrent MCP requests — an unexpectedly slow encode on one
// request would block the shared event loop for every other in-flight
// request too. `knowhow-axi` is a single-invocation, single-user CLI
// process: there is no other request sharing this event loop, so a slow
// encode only ever costs the one caller who invoked it. Copying the cap here
// would defend against a problem this process structurally doesn't have —
// noted explicitly so a future reader doesn't assume the omission was an
// oversight.
import { encode } from "@toon-format/toon";

/**
 * Pure `value -> TOON string` wrapper. Every other file in this package
 * reaches TOON encoding only through this function — no other file imports
 * `@toon-format/toon` directly (enforced by `domain/no-adapter-imports.test.ts`
 * for everything under `domain/`).
 *
 * Any error `@toon-format/toon`'s own `encode` throws (a malformed/circular
 * input, an internal encoder bug) propagates to the caller unchanged — the
 * `app/*-command.ts` call site is responsible for deciding how to surface
 * that failure. This function itself stays a plain, throwing pure function.
 */
export function encodeToon(value: unknown): string {
  return encode(value);
}
