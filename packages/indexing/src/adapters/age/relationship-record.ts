// Runtime shape this adapter requires of each element of
// `GraphStore.upsertEntities`'s `relationships: unknown[]` parameter
// (domain/ports.ts's frozen signature — matching spec-indexing.md's
// `GraphStore` interface verbatim, which itself types `upsertEntities`'s
// input as the (also loosely-shaped) `EntityExtraction`). JUDGMENT CALL: the
// frozen port types `relationships` as `unknown[]`, not a concrete DTO — see
// age-graph-store.ts's header comment for the full writeup of why. This file
// fixes the shape THIS adapter (the sole implementer) requires, and
// validates every element against it at runtime (never a silent/partial
// cast), so a malformed caller input fails loudly and immediately rather
// than writing a corrupt row or a mismatched entity reference.

import type { FactContextWrite } from "../../domain/dtos.js";

export interface UpsertRelationshipRecord {
  fromEntity: { type: string; name: string };
  toEntity: { type: string; name: string };
  rel: string;
  weight?: number;
  metadata?: Record<string, unknown>;
  // REQUIRED, not optional: "each link is a claim and gets a fact_context
  // row" (spec-fact-context.md "Where context attaches") — unlike entities,
  // which get none. A relationship with no factContext is a caller bug, not
  // a degrade-to-empty case.
  factContext: FactContextWrite;
  // Raw, UNRESOLVED in-text supersession reference text (this stage's task
  // brief, "indexing/'s WRITE PATH ONLY": "supersedesRef resolved via the
  // same separate-lookup-step pattern Layer 2 established, written to
  // fact_supersessions with detected_by='in_text'") — same convention as
  // Layer 2's `PropositionWrite.supersedesRef` (domain/dtos.ts). Resolved by
  // age-graph-store.ts AFTER it inserts this relationship's own
  // fact_context row (the row `resolveAndInsertSupersession` needs a
  // generated id for) — never here, this file only validates shape.
  supersedesRef?: string;
}

export class InvalidRelationshipRecordError extends Error {
  constructor(
    readonly index: number,
    readonly reason: string,
  ) {
    super(`indexing/adapters/age: relationships[${index}] is not a valid relationship record: ${reason}`);
    this.name = "InvalidRelationshipRecordError";
  }
}

function isEntityRef(value: unknown): value is { type: string; name: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Record<string, unknown>).type === "string" &&
    typeof (value as Record<string, unknown>).name === "string"
  );
}

const isNonEmptyString = (v: unknown): boolean => typeof v === "string" && v.length > 0;
const isObject = (v: unknown): boolean => typeof v === "object" && v !== null;
const isAbsentOr = (v: unknown, type: string): boolean => v === undefined || typeof v === type;

// Ordered checks; the first failing one supplies the error reason.
const RECORD_CHECKS: ReadonlyArray<readonly [(r: Record<string, unknown>) => boolean, string]> = [
  [(r) => isEntityRef(r.fromEntity), "fromEntity must be { type: string; name: string }"],
  [(r) => isEntityRef(r.toEntity), "toEntity must be { type: string; name: string }"],
  [(r) => isNonEmptyString(r.rel), "rel must be a non-empty string"],
  [
    (r) => isObject(r.factContext),
    "factContext is required — every link is a claim (spec-fact-context.md 'Where context attaches')",
  ],
  [(r) => isAbsentOr(r.weight, "number"), "weight, when present, must be a number"],
  [(r) => isAbsentOr(r.supersedesRef, "string"), "supersedesRef, when present, must be a string"],
];

/** Validates and narrows one `relationships[]` element. Throws
 * `InvalidRelationshipRecordError` (never returns a partially-valid record)
 * on the first structural problem found. */
export function parseRelationshipRecord(raw: unknown, index: number): UpsertRelationshipRecord {
  if (typeof raw !== "object" || raw === null) {
    throw new InvalidRelationshipRecordError(index, "expected an object");
  }
  const record = raw as Record<string, unknown>;
  const failed = RECORD_CHECKS.find(([ok]) => !ok(record));
  if (failed) throw new InvalidRelationshipRecordError(index, failed[1]);

  return {
    fromEntity: record.fromEntity as UpsertRelationshipRecord["fromEntity"],
    toEntity: record.toEntity as UpsertRelationshipRecord["toEntity"],
    rel: record.rel as string,
    weight: typeof record.weight === "number" ? record.weight : undefined,
    metadata: isObject(record.metadata) ? (record.metadata as Record<string, unknown>) : undefined,
    factContext: record.factContext as FactContextWrite,
    supersedesRef: typeof record.supersedesRef === "string" ? record.supersedesRef : undefined,
  };
}
