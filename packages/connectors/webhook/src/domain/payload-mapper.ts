// PayloadMapper (spec-webhook-connector.md "Field mapping") — the pure
// domain service this module's bulk of unit tests live against: JSON body in,
// a `SyncEvent` (reusing `connectors-runtime`'s own type, never redeclared)
// or a typed mapping error out. Zero I/O (architecture rule 4) — `receivedAt`
// is passed in by the caller (the ONE thing this function would otherwise
// need a wall clock for), keeping this function itself deterministic and
// unit-testable with no fake clock machinery (rule-testing rule 6).
//
// This file implements every coercion/422 rule in the spec's "Field mapping"
// section verbatim — see each function's own comment for the exact rule it
// encodes.

import type { SourceDocument, SyncEvent } from "@knowhow/connectors-runtime";

import type { FieldMapping } from "./field-mapping.js";
import type { WebhookContainerFormat } from "./webhook-container.js";

/** One machine-readable mapping failure — the exact shape the `422` response
 *  body's list is built from (spec, "Response codes": "machine-readable list
 *  of `{field, path, problem}`"). `path` is the empty string for a
 *  body-level problem (not-an-object, array body) that never resolved a
 *  configured path at all. */
export interface MappingProblem {
  readonly field: string;
  readonly path: string;
  readonly problem: string;
}

export type PayloadMappingOutcome =
  | { readonly ok: true; readonly event: SyncEvent }
  | { readonly ok: false; readonly problems: readonly MappingProblem[] };

const SOURCE_ID_MAX_LENGTH = 512;

/** Deliberately permissive but bounded: date-only or full date-time, an
 *  optional fractional-seconds part, and an optional `Z`/offset suffix — the
 *  shapes `JSON.stringify(new Date())`/most no-code tools actually emit.
 *  Anything else is "present but garbage" per the spec, an actionable caller
 *  bug (`422`), never silently accepted.
 *
 *  Split into a date-only regex plus a separate time-suffix regex (rather
 *  than one regex with the whole time part optional) so neither exceeds
 *  SonarQube's regex-complexity threshold (S5843) — `isIso8601` below
 *  recombines them with the exact same accept/reject behavior as the single
 *  combined pattern this replaced. */
const ISO_8601_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ISO_8601_TIME_SUFFIX_REGEX = /^T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;

function isIso8601(value: string): boolean {
  const timeStart = value.indexOf("T");
  if (timeStart === -1) {
    return ISO_8601_DATE_REGEX.test(value);
  }
  return ISO_8601_DATE_REGEX.test(value.slice(0, timeStart)) && ISO_8601_TIME_SUFFIX_REGEX.test(value.slice(timeStart));
}

/**
 * Resolves one dot-path segment at a time against `body` (spec, "Field
 * mapping": "dot-separated segments, each either an object key or a
 * non-negative integer array index"). At each step: an array requires the
 * NEXT segment to be a non-negative integer (else the path is "missing", not
 * an error — see each coercion function's own missing-vs-garbage handling);
 * a plain object is indexed by key; anything else (a scalar, `null`,
 * `undefined`) short-circuits to `undefined` — you cannot index into it.
 * Returns `undefined` for anything the path fails to reach; NEVER throws.
 */
export function resolveDotPath(body: unknown, path: string): unknown {
  let current: unknown = body;
  for (const segment of path.split(".")) {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) {
        return undefined;
      }
      current = current[Number(segment)];
    } else if (typeof current === "object") {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

/** `undefined`/`null` both count as "the field is absent" — the exact
 *  symmetry the spec draws for the optional fields ("absent or `null` ->
 *  `null`") applied consistently to the required fields too (where absence
 *  is instead a `422`, not a silent default). */
function isAbsent(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

function resolveRequiredStringOrNumber(
  body: unknown,
  path: string,
  field: string,
  maxLength?: number,
): { ok: true; value: string } | { ok: false; problem: MappingProblem } {
  const raw = resolveDotPath(body, path);
  if (isAbsent(raw)) {
    return { ok: false, problem: { field, path, problem: "missing" } };
  }
  if (typeof raw !== "string" && typeof raw !== "number") {
    return { ok: false, problem: { field, path, problem: "invalid_type" } };
  }
  const value = typeof raw === "number" ? String(raw) : raw;
  if (maxLength !== undefined && value.length > maxLength) {
    return { ok: false, problem: { field, path, problem: "too_long" } };
  }
  return { ok: true, value };
}

/** `content` (required): "must resolve to a string. Missing, or resolving to
 *  an object/array/number -> 422" — deliberately NO number coercion here,
 *  unlike `sourceId`/`title`/`sourceUrl` (spec: "Deliberately no implicit
 *  JSON-stringification of objects — that silently indexes garbage"). */
function resolveRequiredString(body: unknown, path: string, field: string): { ok: true; value: string } | { ok: false; problem: MappingProblem } {
  const raw = resolveDotPath(body, path);
  if (isAbsent(raw)) {
    return { ok: false, problem: { field, path, problem: "missing" } };
  }
  if (typeof raw !== "string") {
    return { ok: false, problem: { field, path, problem: "invalid_type" } };
  }
  return { ok: true, value: raw };
}

/** `title`/`sourceUrl` (optional): "string or number -> coerced string;
 *  absent or `null` -> `null`; other types -> 422". Not configuring the
 *  mapping at all (`path === undefined`) is the same as the field being
 *  absent from the body — both yield `null`, never a problem. */
function resolveOptionalStringOrNumber(
  body: unknown,
  path: string | undefined,
  field: string,
): { ok: true; value: string | null } | { ok: false; problem: MappingProblem } {
  if (path === undefined) {
    return { ok: true, value: null };
  }
  const raw = resolveDotPath(body, path);
  if (isAbsent(raw)) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string" && typeof raw !== "number") {
    return { ok: false, problem: { field, path, problem: "invalid_type" } };
  }
  return { ok: true, value: typeof raw === "number" ? String(raw) : raw };
}

/** `assertedAt` (optional): "if the mapping is configured AND the field is
 *  present, it must parse as ISO-8601 -> else 422 ... If the mapping is
 *  unconfigured OR the field is absent, default to receipt time." */
function resolveAssertedAt(body: unknown, path: string | undefined, receivedAt: string): { ok: true; value: string } | { ok: false; problem: MappingProblem } {
  if (path === undefined) {
    return { ok: true, value: receivedAt };
  }
  const raw = resolveDotPath(body, path);
  if (isAbsent(raw)) {
    return { ok: true, value: receivedAt };
  }
  if (typeof raw !== "string" || !isIso8601(raw)) {
    return { ok: false, problem: { field: "assertedAt", path, problem: "invalid_date" } };
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    return { ok: false, problem: { field: "assertedAt", path, problem: "invalid_date" } };
  }
  return { ok: true, value: new Date(ms).toISOString() };
}

/** `eventTypePath` (optional): "points at a field whose value is 'upsert' or
 *  'delete'. If unset, absent, or unrecognized, the event defaults to
 *  'upsert'" — this NEVER produces a `422`; every non-`"delete"` outcome
 *  (including a configured-but-wrong-shaped value) silently falls back. */
function resolveEventType(body: unknown, path: string | undefined): "upsert" | "delete" {
  if (path === undefined) {
    return "upsert";
  }
  const raw = resolveDotPath(body, path);
  return raw === "delete" ? "delete" : "upsert";
}

/**
 * The domain service itself. `body` is the already-JSON.parsed request body
 * (JSON *syntax* failures are an HTTP-adapter-level concern, since parsing
 * raw bytes is I/O-adjacent — this function only ever sees already-parsed
 * `unknown` data, per architecture rule 4). `receivedAt` must be an ISO-8601
 * string, the caller's own wall-clock "now" (see this file's header comment).
 */
export function mapPayload(mapping: FieldMapping, format: WebhookContainerFormat, body: unknown, receivedAt: string): PayloadMappingOutcome {
  // Array bodies are handled one level up, by `receive-webhook.ts`'s batch/
  // manifest fan-out (plan-webhook-completion.md Phase 1) — this function's
  // contract stays pure single-event-in/single-outcome-out, so it no longer
  // special-cases `Array.isArray(body)` itself.
  if (typeof body !== "object" || body === null) {
    return { ok: false, problems: [{ field: "body", path: "", problem: "not_object" }] };
  }

  const eventType = resolveEventType(body, mapping.eventTypePath);

  const sourceIdResult = resolveRequiredStringOrNumber(body, mapping.sourceId, "sourceId", SOURCE_ID_MAX_LENGTH);

  if (eventType === "delete") {
    // "A 'delete' event requires only a resolvable sourceId; the `content`
    // requirement is waived for deletes" — every other field is irrelevant
    // to a delete envelope, so none of them are even resolved here.
    if (!sourceIdResult.ok) {
      return { ok: false, problems: [sourceIdResult.problem] };
    }
    return { ok: true, event: { type: "delete", sourceId: sourceIdResult.value } };
  }

  return mapUpsert(mapping, format, body, receivedAt, sourceIdResult);
}

/** Upsert path: collects every problem (not fail-fast) so the 422 names every offending field. */
function mapUpsert(
  mapping: FieldMapping,
  format: WebhookContainerFormat,
  body: object,
  receivedAt: string,
  sourceIdResult: ReturnType<typeof resolveRequiredStringOrNumber>,
): PayloadMappingOutcome {
  const contentResult = resolveRequiredString(body, mapping.content, "content");
  const titleResult = resolveOptionalStringOrNumber(body, mapping.title, "title");
  const sourceUrlResult = resolveOptionalStringOrNumber(body, mapping.sourceUrl, "sourceUrl");
  const assertedAtResult = resolveAssertedAt(body, mapping.assertedAt, receivedAt);

  const problems: MappingProblem[] = [sourceIdResult, contentResult, titleResult, sourceUrlResult, assertedAtResult]
    .filter((result): result is { ok: false; problem: MappingProblem } => !result.ok)
    .map((result) => result.problem);

  if (problems.length > 0 || !sourceIdResult.ok || !contentResult.ok || !titleResult.ok || !sourceUrlResult.ok || !assertedAtResult.ok) {
    return { ok: false, problems };
  }

  const document: SourceDocument = {
    sourceId: sourceIdResult.value,
    title: titleResult.value,
    content: contentResult.value,
    sourceUrl: sourceUrlResult.value,
    format,
    assertedAt: assertedAtResult.value,
    metadata: {},
  };

  return { ok: true, event: { type: "upsert", document } };
}
