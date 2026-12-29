// Layer 2 — proposition extraction (spec-indexing.md "Layer 2 — Proposition
// extraction"; spec-fact-context.md axes 1/3/6/7/8/9). Prompt construction +
// response parsing only, provider-independent (same convention as
// layer1-prefix-fusion.ts / layer5-hyde.ts — no provider-specific tuning
// lives here).
//
// NORMATIVE conditionality requirement (spec-indexing.md Layer 2;
// spec-fact-context.md axis 9): a conditional statement ("if the reservation
// exceeds 24h, then late checkout applies") must stay ONE proposition — the
// consequence must never be emitted as a separate, unconditional proposition.
// This is a PROMPT requirement (enforced by instructing the model), guarded
// here by a fixture-driven unit test (enricher.test.ts /
// layer2-propositions.test.ts) that proves the PARSER itself never splits a
// single compound-conditional item into two — i.e. it is a faithful
// passthrough, so the prompt's instruction is the only thing standing between
// the model and a violation, not an accidental parser-side fragmentation.
//
// `ExtractedContext` fields are all optional except `epistemicStatus`
// (spec-indexing.md's Enricher port / domain/dtos.ts) — the model is
// instructed to OMIT a field entirely (never emit `null`) when the source
// text gives no signal, since an absent field has a precise meaning
// downstream (indexing/'s Layer 2 population rules: omitted scopes = inherit
// the chunk default; omitted sensitivity = no narrowing signal).

import { COMPONENT_ALLOWLIST_RE, MAX_COMPONENT_LENGTH, MAX_COMPONENTS } from "../../domain/component-normalization.js";
import type { ExtractedContext, ExtractedProposition } from "../../domain/dtos.js";

const EPISTEMIC_STATUSES = ["stated", "decided", "proposed", "opinion", "question"] as const;
const SENSITIVITIES = ["public", "internal", "restricted", "confidential"] as const;

// Decision D1 (2026-08-09, docs/plans/plan-context-intelligence.md):
// conservative pre-check only — the DB CHECK (migration 0014) is the
// authoritative "< 1 year" gate; this uses a flat 365-day threshold rather
// than replicating Postgres's own calendar-year INTERVAL arithmetic exactly
// (leap-year edge cases could diverge slightly), which is fine here because
// being MORE conservative at the parsing layer only ever drops a borderline
// value earlier (degrade, never insert something the DB might reject) —
// never lets an invalid one through.
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

const LAYER2_PROMPT_HEAD = `You are decomposing one chunk of text from a knowledge base into atomic propositions.

A proposition is a single, self-contained factual statement — pronouns resolved and any
necessary context inlined — so it is meaningful entirely on its own, out of context.

CRITICAL — conditional statements: if a statement has a condition and a consequence (for
example "if the reservation exceeds 24 hours, then late checkout applies"), keep the WHOLE conditional statement as ONE proposition. NEVER split it into a separate, unconditional
proposition for the consequence alone — "late checkout applies" on its own, without its
condition, is not a fact this chunk actually supports.

For each proposition, also determine:
- "epistemicStatus" (required): one of "stated" (asserted as fact), "decided" (an explicit
  decision was made), "proposed" (under discussion, not settled), "opinion" (one person's
  view, not asserted as org truth), or "question" (interrogative).
- "scopes" (optional): an array of scope tags such as "project:foo" or "group:bar" — include
  this ONLY if the text explicitly says this proposition applies to a narrower or different
  scope than the rest of the document. Omit the field entirely otherwise (do not guess).
- "effectiveFrom" / "effectiveUntil" (optional): ISO 8601 timestamps — include ONLY if the text
  states an explicit validity window.
- "recurrence" (optional): exactly "annual" — include ONLY if the text says this proposition
  recurs every year (e.g. "every December", "each holiday season") AND you can also give
  "effectiveFrom"/"effectiveUntil" above as ONE representative occurrence's start/end dates (the
  month and day are what matter; the specific year is just an example year), spanning under one
  year. If the text implies annual/recurring applicability but you cannot pin down specific
  start/end dates, do NOT include "recurrence" — use "recurrenceHint" instead.
- "recurrenceHint" (optional): a short verbatim phrase describing detected recurring applicability
  (e.g. "every December") — include this whenever the text implies the proposition recurs
  annually, whether or not you were also able to give "recurrence" + its dates above.
- "environment" (optional): e.g. "production", "staging" — include ONLY if stated.
- "region" (optional): e.g. "uk", "us-ny" — include ONLY if stated.
- "components" (optional): an array of short, lowercase, free-form tags naming which
  subsystem/component/aspect of the project this proposition concerns (e.g. "auth", "billing",
  "pricing-engine") — include ONLY if the text clearly concerns a specific, named subsystem; omit
  entirely for general-purpose statements. Use the source text's own terms — do not invent a
  taxonomy.
- "sensitivity" (optional): one of "public", "internal", "restricted", "confidential" — include
  ONLY if the text implies THIS SPECIFIC proposition is more sensitive than the rest of the
  document (e.g. it names an individual or another PII signal). Omit otherwise.
- "supersedesRef" (optional): a short phrase describing a prior fact this proposition replaces
  — include ONLY if the text explicitly says so (e.g. "this replaces the December 2025 policy").

Respond with JSON only, no prose before or after, in exactly this shape:
{"propositions": [{"content": "...", "epistemicStatus": "stated", "scopes": ["..."], "effectiveFrom": "...", "effectiveUntil": "...", "recurrence": "annual", "recurrenceHint": "...", "environment": "...", "region": "...", "components": ["..."], "sensitivity": "...", "supersedesRef": "..."}]}

Omit any optional field entirely from an item when the text gives no signal for it — never set
it to null. A chunk with no factual content can produce an empty "propositions" array.

IMPORTANT — each element of the "propositions" array MUST be a JSON object — never a bare
string. For example, {"propositions": ["some fact"]} is WRONG; {"propositions": [{"content":
"some fact", "epistemicStatus": "stated"}]} is correct.

Chunk content:
"""
`;

export function buildLayer2Prompt(content: string): string {
  return `${LAYER2_PROMPT_HEAD}${content}
"""`;
}

/** Thrown when the model's (already-parsed-as-JSON) response doesn't carry
 * the shape Layer 2 requires — the same distinct-failure-mode convention as
 * `Layer1ResponseShapeError`/`Layer5ResponseShapeError`. */
export class Layer2ResponseShapeError extends Error {
  constructor(reason: string) {
    super(`enrichment/ Layer 2 (extractPropositions): model response did not match the expected shape — ${reason}`);
    this.name = "Layer2ResponseShapeError";
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isEpistemicStatus(value: unknown): value is ExtractedContext["epistemicStatus"] {
  return typeof value === "string" && (EPISTEMIC_STATUSES as readonly string[]).includes(value);
}

function isSensitivity(value: unknown): value is NonNullable<ExtractedContext["sensitivity"]> {
  return typeof value === "string" && (SENSITIVITIES as readonly string[]).includes(value);
}

/** Assigns `context[key] = value` only when `value` is present (not
 * `undefined`/`null`) and passes `guard`, otherwise throws — the shared shape
 * for every optional `ExtractedContext` field below. */
function assignOptionalStringField(
  context: ExtractedContext,
  key: "environment" | "region" | "supersedesRef",
  value: unknown,
  index: number,
): void {
  if (value === undefined || value === null) {
    return;
  }
  if (!isNonEmptyString(value)) {
    throw new Layer2ResponseShapeError(`propositions[${index}].${key} must be a non-empty string when present`);
  }
  context[key] = value;
}

// Strict ISO-8601 date-or-datetime — deliberately NOT the same lenient
// check `Date.parse` (used by resolveRecurrenceOutcome's span math below)
// applies. V8's `Date.parse` happily accepts ambiguous/non-ISO formats like
// "12/31" or "Dec 1" — the extraction prompt above ("ISO 8601 timestamps")
// asks the model for compliant output, but a live model does not always
// comply. `effective_from`/`effective_until` are `timestamptz` columns
// (0004_create_fact_context.sql); Postgres's own timestamptz parser is far
// stricter than `Date.parse` and rejects those same lenient strings
// outright, which previously crashed the ENTIRE document write with no
// recovery (indexing/adapters/postgres — a passthrough DB error per
// IndexDocument.execute's own doc comment, not a caught-and-degraded
// enrichment failure). Validating here, before the value ever reaches
// `context`, closes that gap the same way the rest of this file guards
// untrusted LLM output.
// Split into a date-only regex plus a separate time-suffix regex (rather
// than one regex with the whole time part optional) so neither exceeds
// SonarQube's regex-complexity threshold (S5843) — `isValidIsoDate` below
// recombines them with the exact same accept/reject behavior as the single
// combined pattern this replaced.
const ISO_8601_DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ISO_8601_TIME_SUFFIX_PATTERN = /^T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?$/;

function isIso8601Shaped(value: string): boolean {
  const timeStart = value.indexOf("T");
  if (timeStart === -1) {
    return ISO_8601_DATE_ONLY_PATTERN.test(value);
  }
  return ISO_8601_DATE_ONLY_PATTERN.test(value.slice(0, timeStart)) && ISO_8601_TIME_SUFFIX_PATTERN.test(value.slice(timeStart));
}

// `Date.parse` silently rolls an out-of-range day-of-month into the next
// month (e.g. `Date.parse("2024-02-30")` succeeds as 2024-03-01) instead of
// rejecting it, so shape + Date.parse alone still lets a calendar-invalid
// but ISO-shaped date (Feb 30, Apr 31, Feb 29 on a non-leap year — a
// realistic LLM hallucination) through to the same Postgres timestamptz
// column that rejects it outright, reintroducing the whole-document-write
// crash this validation exists to prevent. Re-derive the date from its own
// y/m/d literal via Date.UTC and check it round-trips exactly.
function isValidCalendarDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isValidIsoDate(value: string): boolean {
  if (!isIso8601Shaped(value) || Number.isNaN(Date.parse(value))) {
    return false;
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  return isValidCalendarDate(year, month, day);
}

/** Assigns `context[key] = value` only when `value` is present, a non-empty
 * string (else throws — a wrong TYPE is still a structural shape error),
 * AND a strictly ISO-8601-formatted date/datetime (else SILENTLY DROPPED,
 * never thrown — the same untrusted-LLM-output posture as recurrence/
 * components below, not a shape error, since the field is merely absent,
 * not malformed-shaped). */
function assignOptionalDateField(
  context: ExtractedContext,
  key: "effectiveFrom" | "effectiveUntil",
  value: unknown,
  index: number,
): void {
  if (value === undefined || value === null) {
    return;
  }
  if (!isNonEmptyString(value)) {
    throw new Layer2ResponseShapeError(`propositions[${index}].${key} must be a non-empty string when present`);
  }
  if (!isValidIsoDate(value)) {
    return;
  }
  context[key] = value;
}

// Decision D1's per-response extraction-quality counters (Observability &
// rollback, WP3) — "an adapters-layer concern, consistent with where the
// repo's console convention actually lives" (ground truth: search/domain
// and search/app never log; the console convention is adapters/composition-
// layer). This file lives under adapters/llm/, so the log line belongs
// here, not in indexing/app's ingest pipeline (which never sees the raw LLM
// response, only the already-parsed ExtractedContext).
export interface RecurrenceExtractionCounts {
  emitted: number;
  droppedInvalidEnum: number;
  droppedMissingAnchor: number;
  droppedInvalidSpan: number;
  hintWritten: number;
}

function newRecurrenceExtractionCounts(): RecurrenceExtractionCounts {
  return { emitted: 0, droppedInvalidEnum: 0, droppedMissingAnchor: 0, droppedInvalidSpan: 0, hintWritten: 0 };
}

/**
 * Pure recurrence-validation logic (Decision D1, 2026-08-09,
 * docs/plans/plan-context-intelligence.md; spec-fact-context.md axis 2):
 * closed enum + anchor-required + <1-year-span, ALL silently-drop (never
 * throw) on failure — untrusted LLM output degrades, the same posture every
 * other extraction field in this file takes, deliberately overriding this
 * file's usual throw-on-invalid-enum convention (sensitivity/
 * epistemicStatus above) because D1's spec text is explicit: "parsing drops
 * recurrence (not the whole fact)".
 */
function resolveRecurrenceOutcome(
  rawRecurrence: unknown,
  effectiveFrom: string | undefined,
  effectiveUntil: string | undefined,
): "annual" | "invalid_enum" | "missing_anchor" | "invalid_span" | undefined {
  if (rawRecurrence === undefined || rawRecurrence === null) {
    return undefined;
  }
  if (rawRecurrence !== "annual") {
    return "invalid_enum";
  }
  if (effectiveFrom === undefined || effectiveUntil === undefined) {
    return "missing_anchor";
  }
  const fromMs = Date.parse(effectiveFrom);
  const untilMs = Date.parse(effectiveUntil);
  if (!(untilMs > fromMs) || untilMs - fromMs >= ONE_YEAR_MS) {
    return "invalid_span";
  }
  return "annual";
}

/** Applies Decision D1's `recurrence`/`recurrenceHint` fields to `context`,
 * tallying the outcome into `counts` (mutated) for the per-response
 * observability log. MUST run after effectiveFrom/effectiveUntil are
 * already assigned onto `context` — the anchor-presence check reads them
 * off `context`, not off the raw item, so it sees the SAME validated values
 * `context.effectiveFrom`/`effectiveUntil` will actually carry. */
function applyRecurrenceFields(
  context: ExtractedContext,
  item: Record<string, unknown>,
  counts: RecurrenceExtractionCounts,
): void {
  const outcome = resolveRecurrenceOutcome(item["recurrence"], context.effectiveFrom, context.effectiveUntil);
  if (outcome === "annual") {
    context.recurrence = "annual";
    counts.emitted++;
  } else if (outcome === "invalid_enum") {
    counts.droppedInvalidEnum++;
  } else if (outcome === "missing_anchor") {
    counts.droppedMissingAnchor++;
  } else if (outcome === "invalid_span") {
    counts.droppedInvalidSpan++;
  }

  const recurrenceHint = item["recurrenceHint"];
  if (recurrenceHint !== undefined && recurrenceHint !== null && isNonEmptyString(recurrenceHint)) {
    context.recurrenceHint = recurrenceHint;
    counts.hintWritten++;
  }
}

// Decision D2's per-response extraction-quality counters (Observability &
// rollback, WP4) — same one-line-per-parse-call convention as
// RecurrenceExtractionCounts above, but its own separate log line (a
// distinct signal: vocabulary-drift for the golden set, not extraction
// success/failure).
export interface ComponentsExtractionCounts {
  emitted: number; // total normalized values kept across the whole response
  dropped: number; // total raw entries dropped (non-string, non-conforming, over-cap, duplicate)
}

function newComponentsExtractionCounts(): ComponentsExtractionCounts {
  return { emitted: 0, dropped: 0 };
}

/**
 * Pure normalization (Decision D2, 2026-08-09,
 * docs/plans/plan-context-intelligence.md; spec-fact-context.md axis 11,
 * Assumption A3): lowercase, trim, dedupe, allowlist-filter, cap at 8 — NEVER
 * throws (untrusted LLM output degrades, never errors), the deliberate
 * opposite of the wire boundary's reject-on-invalid rule
 * (mcp-server/domain/query-context.ts). Non-conforming entries are dropped
 * individually — a single bad tag never drops the whole field, and a
 * non-array/absent raw value simply yields `undefined` (omitted, never `[]`,
 * matching every other "no signal" optional field in this file).
 */
function normalizeComponents(raw: unknown, counts: ComponentsExtractionCounts): string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of raw) {
    if (normalized.length >= MAX_COMPONENTS) {
      counts.dropped++;
      continue;
    }
    if (typeof entry !== "string") {
      counts.dropped++;
      continue;
    }
    const candidate = entry.trim().toLowerCase();
    if (
      candidate === "" ||
      candidate.length > MAX_COMPONENT_LENGTH ||
      !COMPONENT_ALLOWLIST_RE.test(candidate) ||
      seen.has(candidate)
    ) {
      counts.dropped++;
      continue;
    }
    seen.add(candidate);
    normalized.push(candidate);
    counts.emitted++;
  }
  return normalized.length > 0 ? normalized : undefined;
}

/** Assigns `context.scopes = value` only when present, else throws on a
 * wrong-typed value — same shared shape as `assignOptionalStringField`
 * above, split out for `scopes`' own array-of-strings guard. */
function assignOptionalScopes(context: ExtractedContext, value: unknown, index: number): void {
  if (value === undefined || value === null) {
    return;
  }
  if (!isStringArray(value)) {
    throw new Layer2ResponseShapeError(`propositions[${index}].scopes must be an array of strings when present`);
  }
  context.scopes = value;
}

/** Assigns `context.sensitivity = value` only when present, else throws on a
 * wrong-typed/non-enum value — same shared shape as
 * `assignOptionalStringField` above, split out for `sensitivity`'s own enum
 * guard. */
function assignOptionalSensitivity(context: ExtractedContext, value: unknown, index: number): void {
  if (value === undefined || value === null) {
    return;
  }
  if (!isSensitivity(value)) {
    throw new Layer2ResponseShapeError(`propositions[${index}].sensitivity must be one of ${SENSITIVITIES.join(", ")} when present`);
  }
  context.sensitivity = value;
}

function assignOptionalComponents(context: ExtractedContext, raw: unknown, componentsCounts: ComponentsExtractionCounts): void {
  const components = normalizeComponents(raw, componentsCounts);
  if (components !== undefined) {
    context.components = components;
  }
}

function requireNonEmptyStringField(item: Record<string, unknown>, key: "content", index: number): string {
  const value = item[key];
  if (!isNonEmptyString(value)) {
    throw new Layer2ResponseShapeError(`propositions[${index}].${key} must be a non-empty string`);
  }
  return value;
}

function requireEpistemicStatus(item: Record<string, unknown>, index: number): ExtractedContext["epistemicStatus"] {
  const value = item["epistemicStatus"];
  if (!isEpistemicStatus(value)) {
    throw new Layer2ResponseShapeError(`propositions[${index}].epistemicStatus must be one of ${EPISTEMIC_STATUSES.join(", ")}`);
  }
  return value;
}

/** Bounded, safe-to-log rendering of an unexpected `propositions[]` element
 * for {@link Layer2ResponseShapeError} messages — mirrors `MalformedJsonError`'s
 * `rawText` field precedent (packages/llm-provider/src/chat-model/json-
 * parsing.ts). Truncated to 200 chars: this is one bounded LLM-generated
 * array element, never full document/tenant content, so surfacing it doesn't
 * reopen the leak `packages/indexing/src/app/ingest-pipeline.ts`'s
 * `sanitizeErrorForLog` intentionally guards against. */
function describeInvalidElement(raw: unknown): string {
  try {
    const json = JSON.stringify(raw);
    return (json ?? String(raw)).slice(0, 200);
  } catch {
    return String(raw);
  }
}

/**
 * A low-frequency, stochastic model degenerate-output pattern (confirmed
 * root-cause investigation): a `propositions[]` element sometimes comes back
 * as a bare string instead of an object, 100% correlated with Laravel
 * `lang/*.php` translation-file content (flat, repetitive quoted key/value
 * lists) — the model likely mirrors the input's own flat-string shape
 * instead of the requested object-per-item schema. The same content type
 * also produces thousands of successful, well-shaped propositions elsewhere,
 * so this isn't deterministic and a prompt fix alone can't be trusted to
 * close it — treat a non-empty bare string as shorthand for
 * `{ content, epistemicStatus: "stated" }` (spec-fact-context.md axis 3's
 * documented default epistemic status) instead of losing the whole
 * proposition. This is the same "degrade rather than lose the whole chunk"
 * posture `assignOptionalDateField`/`normalizeComponents` already take
 * elsewhere in this file — genuinely unexpected shapes (arrays, numbers,
 * booleans, null) still hard-throw, now with the offending value logged.
 */
function coerceProposition(raw: unknown, index: number): Record<string, unknown> {
  if (isNonEmptyString(raw)) {
    return { content: raw, epistemicStatus: "stated" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Layer2ResponseShapeError(`propositions[${index}] must be an object — got ${describeInvalidElement(raw)}`);
  }
  return raw as Record<string, unknown>;
}

function parseOneProposition(
  raw: unknown,
  index: number,
  counts: RecurrenceExtractionCounts,
  componentsCounts: ComponentsExtractionCounts,
): ExtractedProposition {
  const item = coerceProposition(raw, index);

  const content = requireNonEmptyStringField(item, "content", index);
  const context: ExtractedContext = { epistemicStatus: requireEpistemicStatus(item, index) };

  assignOptionalScopes(context, item["scopes"], index);
  assignOptionalDateField(context, "effectiveFrom", item["effectiveFrom"], index);
  assignOptionalDateField(context, "effectiveUntil", item["effectiveUntil"], index);
  applyRecurrenceFields(context, item, counts);
  assignOptionalStringField(context, "environment", item["environment"], index);
  assignOptionalStringField(context, "region", item["region"], index);
  assignOptionalComponents(context, item["components"], componentsCounts);
  assignOptionalSensitivity(context, item["sensitivity"], index);
  assignOptionalStringField(context, "supersedesRef", item["supersedesRef"], index);

  return { content, context };
}

export function parseLayer2Response(raw: unknown): ExtractedProposition[] {
  if (typeof raw !== "object" || raw === null) {
    throw new Layer2ResponseShapeError("expected a JSON object");
  }
  const { propositions } = raw as Record<string, unknown>;
  if (!Array.isArray(propositions)) {
    throw new Layer2ResponseShapeError('"propositions" must be an array');
  }

  const counts = newRecurrenceExtractionCounts();
  const componentsCounts = newComponentsExtractionCounts();
  const result = propositions.map((item, index) => parseOneProposition(item, index, counts, componentsCounts));
  // Decision D1's extraction-quality signal (Observability & rollback, WP3)
  // — one summary line per parse call, not per-proposition, so the numerator/
  // denominator (emitted+dropped vs. total propositions) stay computable
  // from a manageable log volume.
  console.info("enrichment: layer2 recurrence extraction", { propositionCount: result.length, ...counts });
  // Decision D2's extraction-quality signal (Observability & rollback, WP4)
  // — same one-line-per-parse-call convention, a separate log line (a
  // distinct signal from recurrence's own).
  console.info("enrichment: layer2 components extraction", { propositionCount: result.length, ...componentsCounts });
  return result;
}
