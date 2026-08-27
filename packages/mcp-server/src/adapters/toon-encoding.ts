// TOON response encoding (docs/plans/plan-axi-mcp-adaptation.md Phase 3 Step
// 2; spec-axi.md R1.1-R1.4). **`adapters/`, not `domain/`** — this file wraps
// the `@toon-format/toon` vendor SDK, and architecture rule 2 is explicit
// that "domain logic must not import infrastructure ... vendor SDKs".
// `packages/embedding/src/adapters/xenova-embedder.ts` is this repo's own
// precedent for exactly this kind of isolation (its own header comment: "the
// ONLY place in [this module] allowed to import [the vendor SDK]") — this
// file plays the same role for mcp-server/'s one TOON dependency, isolated
// so every other file in this module stays free of it.
//
// Spike outcome (Phase 3 Step 1, run against the pinned 4.1.1 exactly as
// installed — see packages/mcp-server/package.json): `encode`/`decode`
// round-trip losslessly for every field type spec-mcp-server.md defines
// (verified in toon-encoding.test.ts below), and the library's own quoting
// (comma/colon/pipe/tab/backslash/quote/newline all trigger a quoted,
// backslash-escaped string literal — confirmed by direct inspection of
// `encode`'s output on adversarial content during the spike) means a crafted
// document CANNOT forge extra keys in the decoded structure — see this
// file's adversarial-fixture tests, which assert exactly that. A timed spike
// run against 150,000 adjacent quote/backslash/comma characters (the
// classic naive-regex-escaper ReDoS shape) completed in single-digit
// milliseconds, linear with input size — no catastrophic-backtracking signal
// found. Per Phase 3 Step 1's decision rule ("do not ship a
// regex-backtracking-vulnerable encoder... unless... escalate to the user"),
// this spike found no such risk, so no escalation was needed.
import { encode } from "@toon-format/toon";

import type { ToonEncoderPort } from "../domain/toon-encoder.js";

/**
 * Hard input-size cap, checked BEFORE any call into the TOON library
 * (docs/plans/plan-axi-mcp-adaptation.md Phase 3 Step 2). This is
 * defense-in-depth on top of the spike's ReDoS vetting above, not a
 * substitute for it — it bounds the blast radius of an unexpectedly-slow
 * *valid* encode (or an edge case the spike's finite test corpus didn't
 * catch), not a confirmed-vulnerable library.
 *
 * Deliberately NOT a `setTimeout`/`Promise.race` wrapper around the `encode`
 * call: `encodeToon` is synchronous and Node is single-threaded, so a
 * timeout race around a synchronous call cannot actually preempt it — the
 * encoder would still block the shared event loop for its full duration
 * regardless of a promise racing against it (Security review,
 * "Resource exhaustion"). A synchronous size check taken before the call is
 * the only mechanism that actually bounds worst-case cost here.
 *
 * Default 200,000 characters — "comfortably above `limit`-max-50 x Phase 1's
 * ~500-char truncated previews, but low enough to bound an untruncated
 * `knowhow_fetch` detail view, the one caller whose content isn't
 * pre-truncated by Phase 1" (plan Phase 3 Step 2).
 */
export const TOON_MAX_INPUT_CHARS = 200_000;

/**
 * Thrown by `encodeToon` when the serialized input exceeds
 * `TOON_MAX_INPUT_CHARS`, WITHOUT the TOON library ever being invoked — a
 * distinct, named error (plan Phase 3 Step 2) so `tool-registrations.ts`'s
 * catch-and-convert-via-`encodingFailed` logic (Step 4) can treat it exactly
 * like any other encode failure, while `toon-encoding.test.ts` can assert on
 * its specific type to prove the size cap short-circuits before the library
 * call (not just that SOME error was thrown).
 */
export class ToonInputTooLargeError extends Error {
  constructor(
    readonly actualChars: number,
    readonly maxChars: number,
  ) {
    super(
      `toon-encoding: serialized input is ${String(actualChars)} characters, exceeding TOON_MAX_INPUT_CHARS (${String(maxChars)}) — refused before invoking the TOON library`,
    );
    this.name = "ToonInputTooLargeError";
  }
}

/**
 * Pure `value -> TOON string` wrapper (plan Phase 3 Step 2: "a pure
 * `encodeToon(value: unknown): string` wrapping the chosen library"). Every
 * other file in this module reaches TOON encoding only through this function
 * — no other file imports `@toon-format/toon` directly.
 *
 * Size is measured via `JSON.stringify` — a cheap, always-available proxy
 * for "how much data is this" that doesn't itself require touching the TOON
 * library, so the size check genuinely runs BEFORE any library call for an
 * oversized input, not just conceptually before it.
 *
 * A replacer maps `undefined` -> `null` before measuring (code-review
 * finding): plain `JSON.stringify` OMITS an object key whose value is
 * `undefined` entirely, but `@toon-format/toon`'s `encode` renders that same
 * field as an explicit `null` in its output (confirmed by this file's own
 * adversarial-fixture tests). Left unmapped, a payload rich in optional
 * `undefined` fields (e.g. `related_entities` omitted when `include_related`
 * wasn't set) would measure smaller here than the TOON string it actually
 * produces, letting an over-cap input slip past this check.
 *

 * Any error `@toon-format/toon`'s own `encode` throws (a malformed/circular
 * input, an internal encoder bug) propagates to the caller unchanged —
 * `tool-registrations.ts`'s call site (Step 4) is responsible for catching
 * and converting ANY throw from this function (this one or the library's
 * own) via `domain/errors.ts`'s `encodingFailed`, per the Reliability NFR.
 * This function itself stays a plain, throwing pure function — no
 * try/catch-and-swallow here, matching this repo's convention of pushing
 * error-shape decisions to the one shared adapter seam, not scattering them
 * across every function that can fail.
 */
export function encodeToon(value: unknown): string {
  const serialized = JSON.stringify(value, (_key, propertyValue: unknown) => (propertyValue === undefined ? null : propertyValue));
  const size = serialized.length;
  if (size > TOON_MAX_INPUT_CHARS) {
    throw new ToonInputTooLargeError(size, TOON_MAX_INPUT_CHARS);
  }
  return encode(value);
}

/**
 * The sole production `ToonEncoderPort` implementation — a thin wrapper
 * around `encodeToon` above, threaded through `McpServerDeps.toonEncoder`
 * (composition root: apps/server/src/main.ts) so `adapters/http/
 * tool-registrations.ts` depends on the PORT, never this file's free
 * function directly (rule-testing rule 4 — see domain/toon-encoder.ts's own
 * doc comment for the full rationale).
 */
export const toonEncoder: ToonEncoderPort = { encode: encodeToon };
