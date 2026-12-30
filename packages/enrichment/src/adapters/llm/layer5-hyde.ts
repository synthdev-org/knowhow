// Layer 5 — HyDE query enhancement (spec-indexing.md "Layer 5 — HyDE query
// enhancement (query-time only)"). Prompt construction + response parsing
// only, provider-independent, same as Layer 1.
//
// Failure handling is DELIBERATELY DIFFERENT from Layer 1: a malformed or
// empty hypothetical answer is a hard throw here, never a degraded/sentinel
// return. spec-indexing.md's Layer 5 section states the "Known limitation"
// explicitly: "the search layer should be able to fall back to raw-query
// embedding when the hypothetical generation fails or is empty" — search/'s
// future mandatory raw-embed fallback (Phase 4) needs an unambiguous throw to
// detect "generation failed" and switch to embedding the raw question; a
// silently-returned empty string would get embedded as-is and produce a
// useless vector instead of triggering the fallback.
//
// Decision D3 (2026-08-09, docs/plans/plan-context-intelligence.md;
// Assumption A4) — query-context inference widens this SAME prompt/call
// (never a second round-trip) to optionally also ask for `inferredContext`.
// `inferredContext` parsing follows the OPPOSITE-of-the-wire-boundary
// posture every other extraction field in this codebase takes (A3): the
// query text feeding this prompt is attacker-influenceable (calling agents
// routinely embed third-party text in queries — spec's security review), so
// the model's response is untrusted output and is parsed the same way
// enrichment/'s Layer 2/4 treat untrusted LLM extraction — SILENTLY DROP a
// malformed/non-conforming field, never throw, never let it invalidate the
// (already-validated) `answer`. A malformed `inferredContext` degrades to
// "no inference", exactly like an LLM failure/timeout does one level up in
// search/app — inference failure never fails the query.

import { COMPONENT_ALLOWLIST_RE, MAX_COMPONENT_LENGTH, MAX_COMPONENTS } from "../../domain/component-normalization.js";
import type { HypotheticalAnswerResult, InferredQueryContext } from "../../domain/dtos.js";
import { MAX_QUERY_REWRITES } from "../../domain/ports.js";

const MAX_REWRITE_LENGTH = 300;

/** Clamps a caller-requested rewrite count to 0..MAX_QUERY_REWRITES (non-finite/negative => 0). */
function clampExpand(expand: number | undefined): number {
  if (expand === undefined || !Number.isFinite(expand) || expand < 1) {
    return 0;
  }
  return Math.min(Math.floor(expand), MAX_QUERY_REWRITES);
}

// plan-workstream-6.md A4 — untrusted model output: strings only, trimmed,
// 1-300 chars, case-insensitive dedupe, equal-to-question dropped, capped at
// `limit`. Malformed => undefined, never throws.
const squash = (t: string): string => t.trim().replace(/\s+/g, " ").toLowerCase();

function isUsableRewrite(candidate: string): boolean {
  return candidate !== "" && candidate.length <= MAX_REWRITE_LENGTH;
}

function normalizeRewrites(raw: unknown, question: string | undefined, limit: number): string[] | undefined {
  if (limit < 1 || !Array.isArray(raw)) {
    return undefined;
  }
  // Seeding `seen` with the question drops equal-to-question rewrites in the same check.
  const seen = new Set<string>(question === undefined ? [] : [squash(question)]);
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= limit) break;
    const candidate = typeof entry === "string" ? entry.trim() : "";
    const key = squash(candidate);
    if (!isUsableRewrite(candidate) || seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out.length > 0 ? out : undefined;
}

/** Thrown when the model's (already-parsed-as-JSON) response doesn't carry a
 * usable "answer" field — a distinct failure mode from "not JSON at all"
 * (handled upstream at the ChatModel boundary). Never caught internally by
 * this module or by `hypotheticalAnswer` — it propagates to the caller
 * (search/'s future HyDE-vs-raw-embed decision) by design. */
export class Layer5ResponseShapeError extends Error {
  constructor(reason: string) {
    super(`enrichment/ Layer 5 (hypotheticalAnswer): model response did not match the expected shape — ${reason}`);
    this.name = "Layer5ResponseShapeError";
  }
}

// Same charset/caps as Layer 2/4's extraction-side `normalizeComponents`
// (Decision D2, Assumption A3) — shared from `domain/
// component-normalization.ts`, not duplicated within this module
// (layer2-propositions.ts/layer4-entity-extraction.ts import the exact same
// constants; that module's own header comment has the full picture,
// including why mcp-server/'s wire-boundary copy stays separate).
function normalizeInferredComponents(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of raw) {
    if (normalized.length >= MAX_COMPONENTS) {
      break;
    }
    if (typeof entry !== "string") {
      continue;
    }
    const candidate = entry.trim().toLowerCase();
    if (
      candidate === "" ||
      candidate.length > MAX_COMPONENT_LENGTH ||
      !COMPONENT_ALLOWLIST_RE.test(candidate) ||
      seen.has(candidate)
    ) {
      continue;
    }
    seen.add(candidate);
    normalized.push(candidate);
  }
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * `historical` is a closed, single-shaped signal (Decision D3): the ONLY
 * accepted raw value is the literal boolean `true` — anything else (a
 * string `"true"`, `false`, a number, prompt-injected prose) is dropped,
 * never coerced. Mirrors `recurrence`'s own closed-enum-or-drop parsing
 * (layer2-propositions.ts's `applyRecurrenceFields`).
 */
function normalizeHistorical(raw: unknown): true | undefined {
  return raw === true ? true : undefined;
}

/**
 * Parses `raw.inferredContext` defensively (A3 posture) — never throws,
 * returns `undefined` (omitted, never `{}`) when nothing survives parsing,
 * exactly like every other optional extraction field's "no signal" case.
 */
function parseInferredContext(raw: unknown): InferredQueryContext | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const item = raw as Record<string, unknown>;
  const inferred: InferredQueryContext = {};

  const components = normalizeInferredComponents(item["components"]);
  if (components !== undefined) {
    inferred.components = components;
  }
  const historical = normalizeHistorical(item["historical"]);
  if (historical !== undefined) {
    inferred.historical = historical;
  }

  return Object.keys(inferred).length > 0 ? inferred : undefined;
}

// A reworded base prompt must fail loudly, not silently drop the rewrites ask.
function replaceOrThrow(text: string, anchor: string, replacement: string): string {
  if (!text.includes(anchor)) {
    throw new Error(`layer5-hyde: prompt anchor not found: ${anchor}`);
  }
  return text.replace(anchor, () => replacement);
}

const L5_PLAIN_HEAD = `Generate a short hypothetical passage that looks like it could be a correct answer to the question below. It does not need to be factually correct — it only needs to be shaped like a real answer passage (matching the vocabulary and level of detail a real answer would use), so it can be compared to real passages by meaning.

Respond with JSON only, no prose before or after, in exactly this shape:
{"answer": "..."}

Question: `;

// Decision D3 — the SAME call, widened: infer components/temporal intent from the
// question itself (never the fictional answer); both optional, omitted when no signal.
const L5_INFER_HEAD = `Generate a short hypothetical passage that looks like it could be a correct answer to the question below. It does not need to be factually correct — it only needs to be shaped like a real answer passage (matching the vocabulary and level of detail a real answer would use), so it can be compared to real passages by meaning.

Also examine the QUESTION ITSELF (not your hypothetical answer) for two optional signals:
- "components" (optional): an array of short, lowercase, free-form tags naming which
  subsystem/component/aspect of the project the question is asking about (e.g. "auth",
  "billing", "pricing-engine") — include ONLY if the question clearly names or clearly implies
  one; omit entirely for general questions.
- "historical" (optional): the literal boolean true — include ONLY if the question is asking
  about something in the PAST (e.g. "what were the December promotion rules", "what was the
  old policy") rather than the current/ongoing state of things. Omit entirely for a
  current-state question.

Respond with JSON only, no prose before or after, in exactly this shape:
{"answer": "...", "inferredContext": {"components": ["..."], "historical": true}}

Omit "inferredContext" entirely (or omit its "components"/"historical" keys individually) when
the question gives no signal for them — never guess.

Question: `;

export function buildLayer5Prompt(question: string, opts?: { infer?: boolean; expand?: number }): string {
  const expand = clampExpand(opts?.expand);
  if (expand > 0) {
    const base = buildLayer5Prompt(question, { infer: opts?.infer });
    const rewritesBlock = `Also provide "rewrites": an array of up to ${expand} alternative phrasings of the QUESTION ITSELF (not of your hypothetical answer) that keep its meaning but use different wording or vocabulary, each under ${MAX_REWRITE_LENGTH} characters. Omit "rewrites" entirely if you cannot produce a genuinely different phrasing.

`;
    const withShape = replaceOrThrow(
      base,
      opts?.infer
        ? '{"answer": "...", "inferredContext": {"components": ["..."], "historical": true}}'
        : '{"answer": "..."}',
      opts?.infer
        ? '{"answer": "...", "inferredContext": {"components": ["..."], "historical": true}, "rewrites": ["..."]}'
        : '{"answer": "...", "rewrites": ["..."]}',
    );
    return replaceOrThrow(withShape, "Respond with JSON only", `${rewritesBlock}Respond with JSON only`);
  }
  if (!opts?.infer) return `${L5_PLAIN_HEAD}${question}`;

  // Decision D3 — the SAME call, widened: also infer components/temporal
  // intent from the question text itself (never from the hypothetical
  // answer, which is fictional). Both additions are optional and should be
  // omitted entirely when the question gives no signal, same "omit rather
  // than guess" instruction every other enrichment/ prompt already uses.
  return `${L5_INFER_HEAD}${question}`;
}

export function parseLayer5Response(
  raw: unknown,
  opts?: { infer?: boolean; expand?: number; question?: string },
): HypotheticalAnswerResult {
  if (typeof raw !== "object" || raw === null) {
    throw new Layer5ResponseShapeError("expected a JSON object");
  }
  const { answer, inferredContext, rewrites } = raw as Record<string, unknown>;

  if (typeof answer !== "string" || answer.trim() === "") {
    throw new Layer5ResponseShapeError('"answer" must be a non-empty string');
  }

  const result: HypotheticalAnswerResult = { answer };
  // SEARCH_INFER_CONTEXT's consumption gate (Decision D3, Assumption A6):
  // when the caller didn't opt in, don't even parse `inferredContext` — a
  // non-strict model can emit it unrequested (buildLayer5Prompt's `infer`-off
  // prompt never asks for it, but nothing stops a model from including it
  // anyway), and parsing it here would let it flow to search/ regardless of
  // the flag.
  if (opts?.infer) {
    const parsedInference = parseInferredContext(inferredContext);
    if (parsedInference !== undefined) {
      result.inferredContext = parsedInference;
    }
  }
  // Same gate as `infer`: a model may emit `rewrites` unrequested; never surface it.
  const parsedRewrites = normalizeRewrites(rewrites, opts?.question, clampExpand(opts?.expand));
  if (parsedRewrites !== undefined) {
    result.rewrites = parsedRewrites;
  }
  return result;
}
