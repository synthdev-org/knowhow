// Client-side compact `fact_context` narrowing (docs/plans/plan-deliver-axi-cli.md
// Phase 2; docs/specs/spec-knowhow-axi.md R2.1). `mcp-server/` can return a
// result's `fact_context` either already-compact (4 fields,
// `MCP_COMPACT_FACT_CONTEXT_ENABLED` on) or full (~11 fields, off) — R2.1
// requires `knowhow-axi`'s own default output to show exactly the same
// 4-field shape either way, computed client-side rather than trusting
// whatever the server happened to send.
//
// This is the client-side mirror of
// `packages/mcp-server/src/domain/fact-context.ts`'s `WireCompactFactContext`
// interface and `renderFactContext`'s compact branch — same 4 fields, same
// order (`trust_tier`, `sensitivity`, `epistemic_status`, `scopes`).
// `mcp-server/` has no client-facing export of that shape (it's an internal
// domain type of a different module `knowhow-axi` has no dependency edge to
// — `knowhow-axi` only ever sees `mcp-server/`'s wire JSON over MCP, never
// its TypeScript types), so this is independently reimplemented from the raw
// wire JSON rather than imported. A full response is a strict superset of a
// compact one (both always carry these 4 keys), so picking exactly these 4
// keys off either shape produces the same result regardless of which one
// arrived.

export type TrustTier = 1 | 2 | 3;
export type Sensitivity = "public" | "internal" | "restricted" | "confidential";
export type EpistemicStatus = "stated" | "decided" | "proposed" | "opinion" | "question";

export interface CompactFactContext {
  trust_tier: TrustTier;
  sensitivity: Sensitivity;
  epistemic_status: EpistemicStatus;
  scopes: string[];
}

const TRUST_TIERS: readonly TrustTier[] = [1, 2, 3];
const SENSITIVITIES: readonly Sensitivity[] = ["public", "internal", "restricted", "confidential"];
const EPISTEMIC_STATUSES: readonly EpistemicStatus[] = ["stated", "decided", "proposed", "opinion", "question"];

/**
 * Raised when a wire `fact_context` object is missing, or has the wrong
 * type for, one of the 4 compact fields this file's header comment asserts
 * are "always present" — a malformed/renamed server field should surface as
 * `UNEXPECTED_RESPONSE_SHAPE` (query-command.ts's catch block maps this),
 * not silently flow through as `undefined` (code-review finding).
 */
export class MalformedFactContextError extends Error {
  constructor(field: string) {
    super(`mcp-server returned a fact_context missing or with an invalid "${field}" field`);
    this.name = "MalformedFactContextError";
  }
}

function isTrustTier(value: unknown): value is TrustTier {
  return (TRUST_TIERS as readonly unknown[]).includes(value);
}

function isSensitivity(value: unknown): value is Sensitivity {
  return (SENSITIVITIES as readonly unknown[]).includes(value);
}

function isEpistemicStatus(value: unknown): value is EpistemicStatus {
  return (EPISTEMIC_STATUSES as readonly unknown[]).includes(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Extracts exactly the 4 compact fields from a `fact_context` object as
 * received over the wire, regardless of whether the server sent the compact
 * shape (exactly these 4 keys) or the full shape (these 4 plus ~7 more).
 * `factContext` is plain, untyped JSON — a `Record<string, unknown>` shaped
 * object — since it crosses a network/process boundary the wire has no
 * static type for on this side. Throws `MalformedFactContextError` if any of
 * the 4 fields is missing or has the wrong shape, rather than silently
 * producing a corrupted result (code-review finding).
 */
export function narrowFactContext(factContext: Record<string, unknown>): CompactFactContext {
  if (!isTrustTier(factContext.trust_tier)) {
    throw new MalformedFactContextError("trust_tier");
  }
  if (!isSensitivity(factContext.sensitivity)) {
    throw new MalformedFactContextError("sensitivity");
  }
  if (!isEpistemicStatus(factContext.epistemic_status)) {
    throw new MalformedFactContextError("epistemic_status");
  }
  if (!isStringArray(factContext.scopes)) {
    throw new MalformedFactContextError("scopes");
  }
  return {
    trust_tier: factContext.trust_tier,
    sensitivity: factContext.sensitivity,
    epistemic_status: factContext.epistemic_status,
    scopes: factContext.scopes,
  };
}

export interface FactContextRenderOptions {
  fullContext?: boolean;
}

/**
 * Shared per-item `fact_context` rendering for every command's output.
 * `null`/`undefined` on the wire passes through untouched — every wire DTO
 * that carries this field (`packages/indexing/src/domain/dtos.ts`'s
 * `ChunkDetail`/`PropositionDetail`/`RelatedEdge`/search result rows) types
 * it `FactContext | null`, so a missing fact backing a chunk/proposition/
 * related edge is just as legitimate as a missing fact backing a search
 * result, not something callers can assume away. `options.fullContext`
 * (R2.2) restores the full shape untouched instead of narrowing.
 */
export function renderFactContextField(rawFactContext: unknown, options: FactContextRenderOptions): unknown {
  if (rawFactContext === null || rawFactContext === undefined) {
    return null;
  }
  if (options.fullContext) {
    return rawFactContext;
  }
  return narrowFactContext(rawFactContext as Record<string, unknown>);
}
