// Layer 2 fact-context derivation (plan-phase-5.md "Layer 2 — Propositions";
// spec-fact-context.md "Cascade rule" / axes 1/6/9; spec-indexing.md
// "Population at enrichment (Layers 2/4)"). Pure domain logic — given the
// chunk's already-derived `FactContextWrite` plus the overlay
// `enrichment/`'s `extractPropositions` produced for one proposition,
// produces that proposition's own `FactContextWrite`.
//
// `PropositionContextOverlay` is a STRUCTURAL MIRROR of enrichment/'s
// `ExtractedContext` (packages/enrichment/src/domain/dtos.ts), declared here
// rather than imported — indexing/domain never imports another module's
// barrel (architecture rule 2's spirit; the established convention already
// visible in this file's own dtos.ts, which independently declares shapes
// like `FactContext`/`EntityExtraction` rather than importing them). The app
// layer (app/ingest-pipeline.ts), which already depends on
// `@knowhow/enrichment` for the `Enricher` port itself, passes an
// `ExtractedContext` value straight into this function — TypeScript accepts
// it structurally since the field names/types match exactly.

import type { EpistemicStatus, FactContextWrite, Recurrence, Sensitivity } from "./dtos.js";

export interface PropositionContextOverlay {
  scopes?: string[]; // explicit in-text override only; omitted = inherit the chunk default
  epistemicStatus: EpistemicStatus; // required — no chunk-level equivalent to inherit (chunk rows are always 'stated')
  effectiveFrom?: string;
  effectiveUntil?: string;
  // Decision D1 (2026-08-09) — extraction-only, same fallback-through-chunk
  // pattern as effectiveFrom/effectiveUntil below (chunk-level rows never
  // set either, so this always resolves to the overlay's own value or
  // stays unset).
  recurrence?: Recurrence;
  // Decision D1's `extra.recurrence_hint` fallback — an extraction-quality
  // signal only (never read at query time), threaded the same way.
  recurrenceHint?: string;
  environment?: string;
  region?: string;
  sensitivity?: Sensitivity; // narrowing hint only — see narrowSensitivity below for enforcement
  // Decision D2 (2026-08-09) — extraction-only, same fallback-through-chunk
  // pattern as environment/region above, EXCEPT it is never left unset: the
  // chunk-level row always carries `[]` (deriveFactContext), so the `??`
  // fallback below always resolves to a real array either way.
  components?: string[];
}

/**
 * plan-rag-gaps-2026-12.md Phase 2 (INV-S10, found by the audit): the overlay's `scopes` come from an LLM reading document
 * CONTENT, so they must never mint an identity the source was not configured with. `global` and any `note:` tag the chunk does
 * not itself carry are dropped, as is any `project:` or `group:` tag unless the chunk already carries that exact tag (INV-S10); other tags (narrowing labels) pass as before. An overlay left with
 * no tags is treated as omitted (inherit). Applied at derivation, i.e. to NEW writes only; stored rows are never rewritten.
 */
export function guardExtractedScopes(chunkScopes: readonly string[], extracted: readonly string[] | undefined): string[] | undefined {
  if (extracted === undefined) return undefined;
  const kept = extracted.filter((tag) => {
    if (chunkScopes.includes(tag)) return true;
    return !(tag === "global" || tag.startsWith("note:") || tag.startsWith("group:") || tag.startsWith("project:"));
  });
  return kept.length === 0 ? undefined : kept;
}

const SENSITIVITY_RANK: Record<Sensitivity, number> = {
  public: 0,
  internal: 1,
  restricted: 2,
  confidential: 3,
};

/**
 * Narrow-only sensitivity (spec-fact-context.md axis 6: "Extraction may
 * narrow, never widen... Enforced in code (`max(source_default, extracted)`
 * by restrictiveness), not by prompt trust."). Returns the MORE restrictive
 * of `inherited` and `extracted` — `extracted` is never trusted directly.
 * `undefined` (the extraction emitted no sensitivity field) means "no
 * narrowing signal": the inherited value passes through unchanged.
 */
export function narrowSensitivity(inherited: Sensitivity, extracted: Sensitivity | undefined): Sensitivity {
  if (extracted === undefined) {
    return inherited;
  }
  return SENSITIVITY_RANK[extracted] > SENSITIVITY_RANK[inherited] ? extracted : inherited;
}

/**
 * Initializes a proposition's fact-context row FROM its chunk's row, then
 * overlays the extraction-emitted fields (spec-indexing.md "Population at
 * enrichment (Layers 2/4)"; spec-fact-context.md "Cascade rule"):
 *
 *  - an explicit in-text `scopes` REPLACES the inherited default entirely
 *    (never merges), recorded as `scopeSource = 'explicit'`; an omitted
 *    `scopes` keeps `scopeSource = 'inherited'` and the chunk's own scopes
 *    (spec-fact-context.md axis 1's precedence rule).
 *  - `sensitivity` may only narrow (`narrowSensitivity` above) —
 *    spec-fact-context.md axis 6.
 *  - `epistemicStatus` is always the extraction's value — a REQUIRED
 *    `ExtractedContext` field with no chunk-level value to fall back to
 *    (every chunk-level row is `'stated'`, spec-fact-context.md "Where
 *    context attaches").
 *  - `effectiveFrom`/`effectiveUntil`/`recurrence`/`recurrenceHint`/
 *    `environment`/`region` take the extraction's value when present,
 *    otherwise fall through to the chunk's own (all `undefined` on every
 *    chunk-level row today — no enrichment layer populates them before
 *    Layer 2; Decision D1 extends this same rule to `recurrence`/
 *    `recurrenceHint`).
 *  - `components` (Decision D2) takes the extraction's value when present,
 *    otherwise falls through to the chunk's own — but UNLIKE the fields
 *    above, it is never left unset: the chunk-level row always carries `[]`
 *    (never `undefined`), so this field is always a real (possibly empty)
 *    array on the returned row too.
 *  - `assertedAt`/`trustTier` are NEVER overlaid — both are source-config
 *    properties, always inherited verbatim from the chunk
 *    (spec-fact-context.md axis 4: trust tier is "never LLM-assigned"; axis 2:
 *    `assertedAt` is the source's own timestamp, not something extraction
 *    reports).
 */
export function derivePropositionFactContext(
  chunkFactContext: FactContextWrite,
  overlay: PropositionContextOverlay,
): FactContextWrite {
  const explicitScopes = guardExtractedScopes(chunkFactContext.scopes, overlay.scopes);
  const hasExplicitScopes = explicitScopes !== undefined;
  const scopes = hasExplicitScopes ? [...explicitScopes] : [...chunkFactContext.scopes];

  const factContext: FactContextWrite = {
    scopes,
    scopeSource: hasExplicitScopes ? "explicit" : "inherited",
    assertedAt: chunkFactContext.assertedAt,
    trustTier: chunkFactContext.trustTier,
    sensitivity: narrowSensitivity(chunkFactContext.sensitivity, overlay.sensitivity),
    epistemicStatus: overlay.epistemicStatus,
    // Decision D2 (2026-08-09) — NOT-optional (unlike effectiveFrom/
    // effectiveUntil/recurrence/environment/region below, which are only
    // conditionally assigned): always resolves to a real array, since
    // chunkFactContext.components is itself never undefined.
    components: overlay.components ?? chunkFactContext.components,
  };

  const effectiveFrom = overlay.effectiveFrom ?? chunkFactContext.effectiveFrom;
  if (effectiveFrom !== undefined) {
    factContext.effectiveFrom = effectiveFrom;
  }
  const effectiveUntil = overlay.effectiveUntil ?? chunkFactContext.effectiveUntil;
  if (effectiveUntil !== undefined) {
    factContext.effectiveUntil = effectiveUntil;
  }
  const recurrence = overlay.recurrence ?? chunkFactContext.recurrence;
  if (recurrence !== undefined) {
    factContext.recurrence = recurrence;
  }
  const recurrenceHint = overlay.recurrenceHint ?? chunkFactContext.recurrenceHint;
  if (recurrenceHint !== undefined) {
    factContext.recurrenceHint = recurrenceHint;
  }
  const environment = overlay.environment ?? chunkFactContext.environment;
  if (environment !== undefined) {
    factContext.environment = environment;
  }
  const region = overlay.region ?? chunkFactContext.region;
  if (region !== undefined) {
    factContext.region = region;
  }

  return factContext;
}
