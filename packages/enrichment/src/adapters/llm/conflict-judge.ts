// ConflictJudge arm (spec-reconciliation.md design decision 3, "a fourth
// enrichment/ arm, ConflictJudge"). Prompt construction + response parsing
// only, provider-independent, same shape as Layer 5's hyde arm
// (adapters/llm/layer5-hyde.ts) — the smallest existing arm and this file's
// template.
//
// Validation matters here more than in any other arm: spec-reconciliation.md
// decision 3 says "reconciliation/app validates the shape before acting —
// never trusts the LLM output as already-safe to write." This parser is the
// first line of that defense — it is the one place a malformed/adversarial
// LLM response is caught before a caller could act on it (e.g. narrowing a
// fact's scope, or superseding a fact, off an under-specified judgment).

import type { ConflictJudgeFact, ConflictJudgment } from "../../domain/ports.js";

/** Thrown when the model's (already-parsed-as-JSON) response doesn't match
 * ConflictJudgment's declared shape — either the fixed fields (disposition,
 * reasoning) or the fields required for the specific disposition returned.
 * Never caught internally by this module or by `judgeConflict` — it
 * propagates to the caller (reconciliation/app's disposition-handling logic)
 * by design, same convention as every other *ResponseShapeError in this
 * package. */
export class ConflictJudgeResponseShapeError extends Error {
  constructor(reason: string) {
    super(`enrichment/ ConflictJudge (judgeConflict): model response did not match the expected shape — ${reason}`);
    this.name = "ConflictJudgeResponseShapeError";
  }
}

export function buildConflictJudgePrompt(factA: ConflictJudgeFact, factB: ConflictJudgeFact): string {
  return `You are judging whether two facts extracted from a knowledge base genuinely contradict each other.

Fact A (id: ${factA.id}):
"""
${factA.content}
"""
Fact A context: scopes=${JSON.stringify(factA.context.scopes)}, assertedAt=${factA.context.assertedAt}, epistemicStatus=${factA.context.epistemicStatus}, trustTier=${factA.context.trustTier}, sensitivity=${factA.context.sensitivity}

Fact B (id: ${factB.id}):
"""
${factB.content}
"""
Fact B context: scopes=${JSON.stringify(factB.context.scopes)}, assertedAt=${factB.context.assertedAt}, epistemicStatus=${factB.context.epistemicStatus}, trustTier=${factB.context.trustTier}, sensitivity=${factB.context.sensitivity}

Decide which of exactly three dispositions applies:
- "supersede": the two facts genuinely disagree, and one is clearly obsolete relative to the other (e.g. a later, more authoritative statement replacing an earlier one). Identify which fact id is the superseding (still-current) one.
- "split_scope": the two facts genuinely disagree on their face, but both are true under different conditions/scopes (e.g. different regions, environments, or teams). Identify the narrower scopes the OLDER/less-specific fact should be restricted to so it stops conflicting outside where it actually applies. Only narrow scopes, never widen them.
- "unresolved": the facts appear to disagree, but there is not enough evidence to confidently resolve which (if either) is obsolete or how to split scope. Never invent a winner.

If the two facts do not actually contradict at all (they are consistent, or about different subjects), also return "unresolved" with reasoning explaining that no genuine conflict was found.

Respond with JSON only, no prose before or after, in exactly this shape:
{
  "disposition": "supersede" | "split_scope" | "unresolved",
  "supersedingId": "<factA.id or factB.id, present only when disposition is 'supersede'>",
  "scopeNarrowing": [{ "factId": "<id>", "newScopes": ["<scope>", "..."] }],
  "reasoning": "<always present — a short explanation of the judgment, for audit purposes>"
}

Omit "supersedingId" entirely unless disposition is "supersede". Omit "scopeNarrowing" entirely unless disposition is "split_scope". "reasoning" is always required.`;
}

const DISPOSITIONS: ReadonlySet<unknown> = new Set(["supersede", "split_scope", "unresolved"]);

function isDisposition(value: unknown): value is ConflictJudgment["disposition"] {
  return DISPOSITIONS.has(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function parseNarrowingEntry(entry: unknown, index: number): { factId: string; newScopes: string[] } {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    throw new ConflictJudgeResponseShapeError(`"scopeNarrowing[${index}]" must be an object`);
  }
  const { factId, newScopes } = entry as Record<string, unknown>;
  if (!isNonEmptyString(factId)) {
    throw new ConflictJudgeResponseShapeError(`"scopeNarrowing[${index}].factId" must be a non-empty string`);
  }
  if (!Array.isArray(newScopes) || !newScopes.every((s) => typeof s === "string")) {
    throw new ConflictJudgeResponseShapeError(`"scopeNarrowing[${index}].newScopes" must be an array of strings`);
  }
  return { factId, newScopes: newScopes as string[] };
}

function parseScopeNarrowing(scopeNarrowing: unknown): { factId: string; newScopes: string[] }[] {
  if (!Array.isArray(scopeNarrowing) || scopeNarrowing.length === 0) {
    throw new ConflictJudgeResponseShapeError(
      '"scopeNarrowing" must be a non-empty array when disposition is "split_scope"',
    );
  }
  return scopeNarrowing.map(parseNarrowingEntry);
}

export function parseConflictJudgeResponse(raw: unknown): ConflictJudgment {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ConflictJudgeResponseShapeError("expected a JSON object");
  }

  const { disposition, supersedingId, scopeNarrowing, reasoning } = raw as Record<string, unknown>;

  if (!isDisposition(disposition)) {
    throw new ConflictJudgeResponseShapeError(
      '"disposition" must be one of "supersede", "split_scope", or "unresolved"',
    );
  }

  if (!isNonEmptyString(reasoning)) {
    throw new ConflictJudgeResponseShapeError('"reasoning" must be a non-empty string');
  }

  if (disposition === "supersede") {
    if (!isNonEmptyString(supersedingId)) {
      throw new ConflictJudgeResponseShapeError(
        '"supersedingId" must be a non-empty string when disposition is "supersede"',
      );
    }
    return { disposition, supersedingId, reasoning };
  }

  if (disposition === "split_scope") {
    return { disposition, scopeNarrowing: parseScopeNarrowing(scopeNarrowing), reasoning };
  }

  // disposition === "unresolved": no disposition-specific fields required.
  return { disposition, reasoning };
}
