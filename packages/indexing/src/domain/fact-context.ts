// Fact-context container-default population (pure domain logic;
// plan-phase-2.md "Fact-context container-default population";
// spec-fact-context.md axes 1/4/6). Given ContextDefaults + the document's
// assertedAt, produces exactly one FactContextWrite - the row IndexDocument
// (a later stage) creates once per chunk, from connector config + document
// metadata only, zero LLM.
//
// `assertedAt` is expected to already be validated (via `parseAssertedAt`) by
// the caller - this function does not re-validate; it only threads the value
// through unchanged. It is deliberately never `now()`/ingestion time - a unit
// test guards this (plan-phase-2.md "Fact-context derivation" testing
// requirement).

import type { ContextDefaults, FactContextWrite } from "./dtos.js";

export function deriveFactContext(contextDefaults: ContextDefaults, assertedAt: string): FactContextWrite {
  return {
    scopes: [...contextDefaults.scopes],
    scopeSource: "inherited",
    assertedAt,
    trustTier: contextDefaults.trustTier,
    sensitivity: contextDefaults.sensitivity,
    epistemicStatus: "stated",
    // Decision D2 (2026-08-09): LLM-extraction-only, same "chunk fallback
    // rows never carry them" treatment environment/region already get
    // (spec-fact-context.md axis 11) — but NOT-optional (unlike those two),
    // so the chunk-level row explicitly carries the empty array rather than
    // an absent field.
    components: [],
  };
}
