// Defense-in-depth re-validation of a ConflictJudgment at the
// reconciliation/domain boundary (spec-reconciliation.md design decision 3:
// "reconciliation/app validates the shape before acting — never trusts the
// LLM output as already-safe to write").
//
// `enrichment/adapters/llm/conflict-judge.ts`'s `parseConflictJudgeResponse`
// already enforces this exact shape once, at the point the raw LLM JSON is
// first parsed into a `ConflictJudgment` — but that's a different module's
// internal parsing step, not something reconciliation/ can see or rely on
// staying correct forever (architecture rule 14: a module's public surface
// is its port, `ConflictJudge.judgeConflict`'s declared return type,
// `ConflictJudgment` — not the private parser behind it). This file
// re-checks the SAME disposition/field-shape invariant one more time, right
// here, so a bug in enrichment/'s parser, a future enrichment/ change that
// weakens it, or any other producer of a `ConflictJudgment` never reaches
// reconciliation/app's write dispatch unchecked. Beyond shape, this also
// checks that any fact id the judgment names back (`supersedingId`, each
// `scopeNarrowing[].factId`) is actually a member of the judged pair — a
// well-formed but hallucinated/unrelated id is exactly the kind of "looks
// valid, isn't safe to act on" case this defense-in-depth layer exists for.
//
// Unlike the enrichment/ parser (which THROWS — a parse failure there is a
// hard "the model gave us garbage" case with no partial data to act on),
// this function returns a discriminated result. reconciliation/app needs to
// log-and-skip one bad judgment and continue the sweep (see
// app/reconciliation-sweep.ts) — a thrown exception here would abort the
// whole per-pair try/catch flow the same way any other unexpected error
// does, losing the "this was specifically a validation rejection, not a
// crash" distinction the Observability section's judgeFailures counter
// wants to keep.

import type { ConflictJudgment } from "@knowhow/enrichment";

export type JudgmentValidationResult =
  | { valid: true; judgment: ConflictJudgment }
  | { valid: false; reason: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function validateSupersedeJudgment(
  supersedingId: unknown,
  reasoning: string,
  pairFactIds: readonly string[],
): JudgmentValidationResult {
  if (!isNonEmptyString(supersedingId)) {
    return { valid: false, reason: 'supersedingId must be a non-empty string when disposition is "supersede"' };
  }
  if (!pairFactIds.includes(supersedingId)) {
    return {
      valid: false,
      reason: `supersedingId must be one of the judged pair's fact ids (got ${JSON.stringify(supersedingId)})`,
    };
  }
  return { valid: true, judgment: { disposition: "supersede", supersedingId, reasoning } };
}

function validateScopeNarrowingEntry(
  entry: unknown,
  index: number,
  pairFactIds: readonly string[],
): { factId: string; newScopes: string[] } | { reason: string } {
  if (entry === null || typeof entry !== "object") {
    return { reason: `scopeNarrowing[${index}] must be an object` };
  }
  const { factId, newScopes } = entry as Record<string, unknown>;
  if (!isNonEmptyString(factId)) {
    return { reason: `scopeNarrowing[${index}].factId must be a non-empty string` };
  }
  if (!pairFactIds.includes(factId)) {
    return { reason: `scopeNarrowing[${index}].factId must be one of the judged pair's fact ids (got ${JSON.stringify(factId)})` };
  }
  if (!Array.isArray(newScopes) || !newScopes.every((scope) => typeof scope === "string")) {
    return { reason: `scopeNarrowing[${index}].newScopes must be an array of strings` };
  }
  return { factId, newScopes: newScopes as string[] };
}

function validateSplitScopeJudgment(
  scopeNarrowing: unknown,
  reasoning: string,
  pairFactIds: readonly string[],
): JudgmentValidationResult {
  if (!Array.isArray(scopeNarrowing) || scopeNarrowing.length === 0) {
    return {
      valid: false,
      reason: 'scopeNarrowing must be a non-empty array when disposition is "split_scope"',
    };
  }

  const validatedNarrowing: { factId: string; newScopes: string[] }[] = [];
  for (let index = 0; index < scopeNarrowing.length; index++) {
    const entryResult = validateScopeNarrowingEntry(scopeNarrowing[index], index, pairFactIds);
    if ("reason" in entryResult) {
      return { valid: false, reason: entryResult.reason };
    }
    validatedNarrowing.push(entryResult);
  }

  return { valid: true, judgment: { disposition: "split_scope", scopeNarrowing: validatedNarrowing, reasoning } };
}

/**
 * Re-validates a `ConflictJudgment`'s disposition-specific shape. Structural
 * (not just a TypeScript-compile-time check) because the value passed in at
 * runtime came from another module's port call — a network boundary in
 * spirit even though this is in-process today (architecture rule 12) — and
 * TypeScript types provide zero runtime guarantee once a value has crossed
 * that boundary. Deliberately typed `unknown` at this function's boundary
 * (same convention as enrichment/'s own `parseConflictJudgeResponse(raw:
 * unknown)`) rather than `ConflictJudgment` — a compile-time-only type would
 * let a genuinely malformed runtime value sail through unchecked, defeating
 * the entire point of a defense-in-depth re-validation.
 *
 * `pairFactIds` is the judged pair's own two fact ids (`[seedFact.id,
 * candidateFact.id]`) — every fact id the model is allowed to name back
 * (`supersedingId`, each `scopeNarrowing[].factId`) MUST be a member of this
 * set. Shape-only validation (a non-empty string) is not enough: a
 * hallucinated or adversarial id that happens to be well-formed but names
 * neither fact in the pair would otherwise be written straight to
 * `fact_supersessions`/`narrowFactScope` by `reconciliation/app` (an
 * unrelated, possibly-unrelated fact silently "superseding" — and thus
 * hiding from search — a fact it was never actually judged against).
 */
export function validateJudgment(judgment: unknown, pairFactIds: readonly string[]): JudgmentValidationResult {
  if (judgment === null || typeof judgment !== "object") {
    return { valid: false, reason: "judgment is not an object" };
  }

  const { disposition, supersedingId, scopeNarrowing, reasoning } = judgment as Record<string, unknown>;

  if (disposition !== "supersede" && disposition !== "split_scope" && disposition !== "unresolved") {
    return {
      valid: false,
      reason: `disposition must be one of "supersede", "split_scope", or "unresolved" (got ${JSON.stringify(disposition)})`,
    };
  }

  if (!isNonEmptyString(reasoning)) {
    return { valid: false, reason: "reasoning must be a non-empty string" };
  }

  if (disposition === "supersede") {
    return validateSupersedeJudgment(supersedingId, reasoning, pairFactIds);
  }

  if (disposition === "split_scope") {
    return validateSplitScopeJudgment(scopeNarrowing, reasoning, pairFactIds);
  }

  // disposition === "unresolved": no disposition-specific fields required.
  return { valid: true, judgment: { disposition, reasoning } };
}
