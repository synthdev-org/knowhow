// FieldMapping value object (spec-webhook-connector.md "Field mapping"): the
// dot-path mapping config a webhook container is created/updated with, plus
// its own write-time validation. Plain data only (architecture rule 4) — no
// DB/HTTP types. Read both by `CreateWebhookContainer`/`UpdateWebhookContainer`
// (write time, this file's `validateFieldMapping`) and by `PayloadMapper`
// (request time, `payload-mapper.ts` — which walks these same paths against
// an inbound JSON body).
//
// "A closed, non-Turing grammar — dot-separated segments, each either an
// object key or a non-negative integer array index (`data.items.0.body`). No
// wildcards, no filters, no functions, no fallbacks" (spec, "Field mapping").
// The grammar itself does not distinguish an object-key segment from an
// array-index segment syntactically — `payload-mapper.ts`'s `resolveDotPath`
// decides that per-segment, at resolution time, based on what it actually
// finds in the body. Syntactic validation here only rules out the
// structurally-impossible: an empty path, or a path with an empty segment
// (`"a..b"`, `".a"`, `"a."`) — precisely the run-time-independent part of the
// grammar.
import { ValidationError } from "./errors.js";

export interface FieldMapping {
  /** Required. Resolved value must be a string or number (§"Field mapping"). */
  readonly sourceId: string;
  /** Required for `upsert` events; waived for `delete` (§"Field mapping"). */
  readonly content: string;
  readonly title?: string;
  readonly sourceUrl?: string;
  readonly assertedAt?: string;
  readonly eventTypePath?: string;
}

/** Every optional dot-path field on `FieldMapping`, validated the same way as
 *  the two required ones when present. */
const OPTIONAL_PATH_FIELDS = ["title", "sourceUrl", "assertedAt", "eventTypePath"] as const;

/**
 * True for a syntactically well-formed dot-path: non-empty, and every
 * dot-separated segment itself non-empty (no leading/trailing/consecutive
 * dots). Does NOT check whether the path resolves against any particular
 * body — that is `payload-mapper.ts`'s job, at request time, against the
 * actual JSON.
 */
export function isValidDotPath(path: string): boolean {
  if (path.length === 0) {
    return false;
  }
  const segments = path.split(".");
  return segments.every((segment) => segment.length > 0);
}

/**
 * Write-time validation (spec-webhook-connector.md "Container config" —
 * "Validation moves from boot time to write time": "mapping paths
 * syntactically valid, required mappings present (`sourceId`, `content`)").
 * Throws the first `ValidationError` found (field name attached) rather than
 * returning a list — `CreateWebhookContainer`/`UpdateWebhookContainer` (this
 * module's own use cases) surface exactly one offending field per the
 * "Management-call error taxonomy" `400` row, which names only one field.
 */
export function validateFieldMapping(mapping: FieldMapping): void {
  if (!isValidDotPath(mapping.sourceId)) {
    throw new ValidationError("fieldMapping.sourceId", "must be a non-empty dot-path");
  }
  if (!isValidDotPath(mapping.content)) {
    throw new ValidationError("fieldMapping.content", "must be a non-empty dot-path");
  }
  for (const field of OPTIONAL_PATH_FIELDS) {
    const value = mapping[field];
    if (value !== undefined && !isValidDotPath(value)) {
      throw new ValidationError(`fieldMapping.${field}`, "must be a non-empty dot-path when present");
    }
  }
}
