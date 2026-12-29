// Layer 4 — GraphRAG entity/relationship extraction (spec-indexing.md "Layer
// 4 — GraphRAG entity graph + community detection"; spec-fact-context.md
// "Where context attaches"). Prompt construction + response parsing only,
// provider-independent, same convention as layer1-prefix-fusion.ts /
// layer2-propositions.ts / layer3-raptor-summary.ts / layer5-hyde.ts — each
// layer file is self-contained (no shared cross-layer parsing helper), so
// this file duplicates the small ExtractedContext-field parsing shape
// layer2-propositions.ts also has, rather than factoring out a shared module
// that no other layer file uses either. ONE deliberate exception WITHIN this
// module: `components`' allowlist/caps ARE factored out
// (`domain/component-normalization.ts`) since layer2/layer4/layer5 all need
// the identical values. `mcp-server/`'s wire boundary enforces the SAME
// charset/caps too but keeps its own copy — `mcp-server` is not allowed to
// depend on `enrichment` directly (`tools/module-graph.json`;
// `mcp-server/domain/query-context.ts`'s own comment explains why) — so that
// one is a deliberate, architecture-mandated duplication, not an oversight.
//
// NORMATIVE asymmetry (spec-fact-context.md "Where context attaches";
// spec-indexing.md Layer 4): entities are referents, never claims, so they
// carry NO context at all. Relationships (links) ARE claims ("service A
// calls service B") and get exactly the same ExtractedContext shape Layer 2
// propositions get — one context per relationship, never per entity. The
// parser below reflects this: `parseEntity` never reads or attaches a
// context field, and `EntityExtraction.entities` items are plain
// `{ type, name }` pairs with nothing else on them.
//
// `entities.type` is a CLOSED set (spec-indexing.md "Data model":
// `'person' | 'service' | 'symbol' | 'concept' | 'file'`) — the prompt
// constrains the model to it and the parser rejects anything else, the same
// closed-set-validation convention Layer 2 uses for `epistemicStatus`/
// `sensitivity`.
//
// The narrow-only-sensitivity and explicit-scope-replace ENFORCEMENT (overlay
// onto the chunk's inherited fact_context row) is indexing/'s job at
// population time, not this parser's — same division of responsibility as
// Layer 2 (see layer2-propositions.ts's header comment). This parser's only
// job is to faithfully extract what the model's response contains.

import { COMPONENT_ALLOWLIST_RE, MAX_COMPONENT_LENGTH, MAX_COMPONENTS } from "../../domain/component-normalization.js";
import type { EntityExtraction, ExtractedContext, ExtractedEntity, ExtractedRelationship } from "../../domain/dtos.js";

const ENTITY_TYPES = ["person", "service", "symbol", "concept", "file"] as const;
const EPISTEMIC_STATUSES = ["stated", "decided", "proposed", "opinion", "question"] as const;
const SENSITIVITIES = ["public", "internal", "restricted", "confidential"] as const;

// Decision D1 (2026-08-09, docs/plans/plan-context-intelligence.md) — same
// conservative pre-check as layer2-propositions.ts's own copy (this file's
// own header comment: "duplicates the small ExtractedContext-field parsing
// shape ... rather than factoring out a shared module").
const ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;

export function buildLayer4EntityExtractionPrompt(content: string): string {
  return `You are extracting named entities and the relationships between them from one chunk of text from a knowledge base, to build a knowledge graph.

For "entities", list every distinct entity mentioned in the text. Each entity has:
- "type" (required): one of "person", "service", "symbol" (e.g. a function, class, or config key), "concept", or "file". Use exactly one of these five values — never invent a new type.
- "name" (required): the entity's name as it appears in the text (resolve pronouns/aliases to the canonical name where possible).

For "relationships", list every relationship the text asserts between two entities. Each relationship has:
- "fromEntity" / "toEntity" (required): each an entity object in the same {"type": "...", "name": "..."} shape as above.
- "rel" (required): a short verb phrase naming the relationship, e.g. "calls", "defined_in", "references", "mentions".
- A relationship is a CLAIM, so it also carries the same per-fact context fields a proposition would:
  - "epistemicStatus" (required): one of "stated", "decided", "proposed", "opinion", "question".
  - "scopes" (optional): an array of scope tags — include ONLY if the text explicitly says this relationship applies to a narrower or different scope than the rest of the document.
  - "effectiveFrom" / "effectiveUntil" (optional): ISO 8601 timestamps — include ONLY if the text states an explicit validity window.
  - "recurrence" (optional): exactly "annual" — include ONLY if the text says this relationship recurs every year AND you can also give "effectiveFrom"/"effectiveUntil" above as ONE representative occurrence's start/end dates (month and day matter; the year is just an example), spanning under one year. If recurring applicability is implied but you cannot pin down dates, use "recurrenceHint" instead.
  - "recurrenceHint" (optional): a short verbatim phrase describing detected recurring applicability (e.g. "every December") — include this whenever recurring applicability is implied, whether or not "recurrence" + dates were also given.
  - "environment" (optional): e.g. "production", "staging" — include ONLY if stated.
  - "region" (optional): e.g. "uk", "us-ny" — include ONLY if stated.
  - "components" (optional): an array of short, lowercase, free-form tags naming which subsystem/component/aspect of the project this relationship concerns (e.g. "auth", "billing", "pricing-engine") — include ONLY if the text clearly concerns a specific, named subsystem; omit entirely otherwise. Use the source text's own terms — do not invent a taxonomy.
  - "sensitivity" (optional): one of "public", "internal", "restricted", "confidential" — include ONLY if the text implies THIS SPECIFIC relationship is more sensitive than the rest of the document.
  - "supersedesRef" (optional): a short phrase describing a prior fact this relationship replaces — include ONLY if the text explicitly says so.

Entities themselves never carry any of the context fields above — only relationships do, because only a relationship asserts something.

Respond with JSON only, no prose before or after, in exactly this shape:
{"entities": [{"type": "...", "name": "..."}], "relationships": [{"fromEntity": {"type": "...", "name": "..."}, "toEntity": {"type": "...", "name": "..."}, "rel": "...", "epistemicStatus": "stated", "scopes": ["..."], "effectiveFrom": "...", "effectiveUntil": "...", "recurrence": "annual", "recurrenceHint": "...", "environment": "...", "region": "...", "components": ["..."], "sensitivity": "...", "supersedesRef": "..."}]}

Omit any optional field entirely from a relationship item when the text gives no signal for it — never set it to null. A chunk with no identifiable entities or relationships can produce empty "entities"/"relationships" arrays.

Chunk content:
"""
${content}
"""`;
}

/** Thrown when the model's (already-parsed-as-JSON) response doesn't carry
 * the shape Layer 4 entity extraction requires — the same distinct-failure-
 * mode convention as `Layer1ResponseShapeError`/`Layer2ResponseShapeError`/
 * `Layer3ResponseShapeError`/`Layer5ResponseShapeError`. */
export class Layer4EntityExtractionResponseShapeError extends Error {
  constructor(reason: string) {
    super(`enrichment/ Layer 4 (extractEntities): model response did not match the expected shape — ${reason}`);
    this.name = "Layer4EntityExtractionResponseShapeError";
  }
}

// Bounded/truncated description of an offending value for inclusion in a
// closed-enum validation error message — e.g. so `epistemicStatus: "maybe"`
// shows up as `(got "maybe")` in the thrown message instead of vanishing
// once `packages/indexing/src/app/ingest-pipeline.ts`'s `sanitizeErrorForLog`
// strips everything but `{name, message}` before logging. Capped short
// enough that this can never become the large-payload leak
// `sanitizeErrorForLog` exists to prevent for the surrounding rawText-
// carrying error — this only ever describes one short enum-typed field's
// actual value, never the full document/response.
const MAX_DESCRIBED_VALUE_LENGTH = 200;

function describeInvalidValue(value: unknown): string {
  const json = value === undefined ? "undefined" : (JSON.stringify(value) ?? String(value));
  return json.length > MAX_DESCRIBED_VALUE_LENGTH ? `${json.slice(0, MAX_DESCRIBED_VALUE_LENGTH)}…` : json;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isEntityType(value: unknown): value is ExtractedEntity["type"] {
  return typeof value === "string" && (ENTITY_TYPES as readonly string[]).includes(value);
}

function isEpistemicStatus(value: unknown): value is ExtractedContext["epistemicStatus"] {
  return typeof value === "string" && (EPISTEMIC_STATUSES as readonly string[]).includes(value);
}

function isSensitivity(value: unknown): value is NonNullable<ExtractedContext["sensitivity"]> {
  return typeof value === "string" && (SENSITIVITIES as readonly string[]).includes(value);
}

/** Assigns `context[key] = value` only when `value` is present (not
 * `undefined`/`null`) and passes the non-empty-string guard, otherwise
 * throws — mirrors layer2-propositions.ts's `assignOptionalStringField`. */
function assignOptionalStringField(
  context: ExtractedContext,
  key: "environment" | "region",
  value: unknown,
  path: string,
): void {
  if (value === undefined || value === null) {
    return;
  }
  if (!isNonEmptyString(value)) {
    throw new Layer4EntityExtractionResponseShapeError(`${path}.${key} must be a non-empty string when present`);
  }
  context[key] = value;
}

// Mirrors layer2-propositions.ts's ISO_8601_DATE_PATTERN/isValidIsoDate —
// see that file's comment for why a strict ISO check is required here
// instead of `Date.parse`'s lenient one: V8 accepts non-ISO strings a
// Postgres `timestamptz` column rejects outright, which crashed the whole
// document write with no recovery before this validation existed.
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

// Mirrors layer2-propositions.ts's isValidCalendarDate/isValidIsoDate fix —
// `Date.parse` silently rolls an out-of-range day-of-month into the next
// month (e.g. `Date.parse("2024-02-30")` succeeds as 2024-03-01) instead of
// rejecting it, so shape + Date.parse alone still lets a calendar-invalid
// but ISO-shaped date through to the same Postgres timestamptz column that
// rejects it outright, reintroducing the whole-document-write crash this
// validation exists to prevent.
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
 * string (else throws), AND a strictly ISO-8601-formatted date/datetime
 * (else SILENTLY DROPPED, never thrown) — mirrors layer2-propositions.ts's
 * `assignOptionalDateField`. */
function assignOptionalDateField(
  context: ExtractedContext,
  key: "effectiveFrom" | "effectiveUntil",
  value: unknown,
  path: string,
): void {
  if (value === undefined || value === null) {
    return;
  }
  if (!isNonEmptyString(value)) {
    throw new Layer4EntityExtractionResponseShapeError(`${path}.${key} must be a non-empty string when present`);
  }
  if (!isValidIsoDate(value)) {
    return;
  }
  context[key] = value;
}

/** Parses one `{ type, name }` entity — deliberately returns ONLY those two
 * fields, never a context: an entity is a referent, not a claim
 * (spec-fact-context.md "Where context attaches"). */
function parseEntity(raw: unknown, path: string): ExtractedEntity {
  if (typeof raw !== "object" || raw === null) {
    throw new Layer4EntityExtractionResponseShapeError(`${path} must be an object`);
  }
  const item = raw as Record<string, unknown>;

  if (!isEntityType(item["type"])) {
    throw new Layer4EntityExtractionResponseShapeError(
      `${path}.type must be one of ${ENTITY_TYPES.join(", ")} (got ${describeInvalidValue(item["type"])})`,
    );
  }
  if (!isNonEmptyString(item["name"])) {
    throw new Layer4EntityExtractionResponseShapeError(`${path}.name must be a non-empty string`);
  }

  return { type: item["type"], name: item["name"] };
}

// Decision D1's per-response extraction-quality counters — same convention
// as layer2-propositions.ts's own copy (its own header comment explains why
// the log line lives at this adapters/llm layer, not indexing/app).
interface RecurrenceExtractionCounts {
  emitted: number;
  droppedInvalidEnum: number;
  droppedMissingAnchor: number;
  droppedInvalidSpan: number;
  hintWritten: number;
}

function newRecurrenceExtractionCounts(): RecurrenceExtractionCounts {
  return { emitted: 0, droppedInvalidEnum: 0, droppedMissingAnchor: 0, droppedInvalidSpan: 0, hintWritten: 0 };
}

/** Same closed-enum + anchor-required + <1-year-span validation as
 * layer2-propositions.ts's `resolveRecurrenceOutcome` — silently drops
 * (never throws), the deliberate exception to this file's
 * throw-on-invalid-enum convention for `recurrence` specifically (Decision
 * D1: "parsing drops recurrence, not the whole fact"). */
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

// Decision D2's per-response extraction-quality counters — same convention
// as layer2-propositions.ts's own copy.
interface ComponentsExtractionCounts {
  emitted: number;
  dropped: number;
}

function newComponentsExtractionCounts(): ComponentsExtractionCounts {
  return { emitted: 0, dropped: 0 };
}

/** Same pure normalization as layer2-propositions.ts's `normalizeComponents`
 * — never throws (untrusted LLM output degrades, never errors), drops
 * non-conforming entries individually, omits the field entirely (never `[]`)
 * when nothing survives. */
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

function applySensitivityAndSupersedes(context: ExtractedContext, item: Record<string, unknown>, path: string): void {
  const sensitivity = item["sensitivity"];
  if (sensitivity !== undefined && sensitivity !== null) {
    if (!isSensitivity(sensitivity)) {
      throw new Layer4EntityExtractionResponseShapeError(
        `${path}.sensitivity must be one of ${SENSITIVITIES.join(", ")} when present (got ${describeInvalidValue(sensitivity)})`,
      );
    }
    context.sensitivity = sensitivity;
  }

  const supersedesRef = item["supersedesRef"];
  if (supersedesRef !== undefined && supersedesRef !== null) {
    if (!isNonEmptyString(supersedesRef)) {
      throw new Layer4EntityExtractionResponseShapeError(`${path}.supersedesRef must be a non-empty string when present`);
    }
    context.supersedesRef = supersedesRef;
  }
}

function parseRelationshipContext(
  item: Record<string, unknown>,
  path: string,
  counts: RecurrenceExtractionCounts,
  componentsCounts: ComponentsExtractionCounts,
): ExtractedContext {
  if (!isEpistemicStatus(item["epistemicStatus"])) {
    throw new Layer4EntityExtractionResponseShapeError(
      `${path}.epistemicStatus must be one of ${EPISTEMIC_STATUSES.join(", ")} (got ${describeInvalidValue(item["epistemicStatus"])})`,
    );
  }

  const context: ExtractedContext = { epistemicStatus: item["epistemicStatus"] };

  const scopes = item["scopes"];
  if (scopes !== undefined && scopes !== null) {
    if (!isStringArray(scopes)) {
      throw new Layer4EntityExtractionResponseShapeError(`${path}.scopes must be an array of strings when present`);
    }
    context.scopes = scopes;
  }

  assignOptionalDateField(context, "effectiveFrom", item["effectiveFrom"], path);
  assignOptionalDateField(context, "effectiveUntil", item["effectiveUntil"], path);
  applyRecurrenceFields(context, item, counts);
  assignOptionalStringField(context, "environment", item["environment"], path);
  assignOptionalStringField(context, "region", item["region"], path);

  const components = normalizeComponents(item["components"], componentsCounts);
  if (components !== undefined) {
    context.components = components;
  }

  applySensitivityAndSupersedes(context, item, path);

  return context;
}

function parseRelationship(
  raw: unknown,
  index: number,
  counts: RecurrenceExtractionCounts,
  componentsCounts: ComponentsExtractionCounts,
): ExtractedRelationship {
  const path = `relationships[${index}]`;
  if (typeof raw !== "object" || raw === null) {
    throw new Layer4EntityExtractionResponseShapeError(`${path} must be an object`);
  }
  const item = raw as Record<string, unknown>;

  const fromEntity = parseEntity(item["fromEntity"], `${path}.fromEntity`);
  const toEntity = parseEntity(item["toEntity"], `${path}.toEntity`);

  if (!isNonEmptyString(item["rel"])) {
    throw new Layer4EntityExtractionResponseShapeError(`${path}.rel must be a non-empty string`);
  }

  const context = parseRelationshipContext(item, path, counts, componentsCounts);

  return { fromEntity, toEntity, rel: item["rel"], context };
}

export function parseLayer4EntityExtractionResponse(raw: unknown): EntityExtraction {
  if (typeof raw !== "object" || raw === null) {
    throw new Layer4EntityExtractionResponseShapeError("expected a JSON object");
  }
  const { entities, relationships } = raw as Record<string, unknown>;

  if (!Array.isArray(entities)) {
    throw new Layer4EntityExtractionResponseShapeError('"entities" must be an array');
  }
  if (!Array.isArray(relationships)) {
    throw new Layer4EntityExtractionResponseShapeError('"relationships" must be an array');
  }

  const counts = newRecurrenceExtractionCounts();
  const componentsCounts = newComponentsExtractionCounts();
  const parsedRelationships = relationships.map((item, index) =>
    parseRelationship(item, index, counts, componentsCounts),
  );
  // Decision D1's extraction-quality signal (Observability & rollback, WP3)
  // — same one-line-per-parse-call convention as layer2-propositions.ts.
  console.info("enrichment: layer4 recurrence extraction", { relationshipCount: parsedRelationships.length, ...counts });
  // Decision D2's extraction-quality signal (Observability & rollback, WP4).
  console.info("enrichment: layer4 components extraction", {
    relationshipCount: parsedRelationships.length,
    ...componentsCounts,
  });

  return {
    entities: entities.map((item, index) => parseEntity(item, `entities[${index}]`)),
    relationships: parsedRelationships,
  };
}
