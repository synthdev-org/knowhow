// Shared composite `(sortKey, id)` keyset-cursor primitive (architecture.md's
// "skip ceremony for a plain function with no plausible second backing
// technology" carve-out — same non-module-exception status as `crypto/`,
// `net-guards/`, `lazy-load/`, `framing/`, not a module from
// spec-modules.md's list).
//
// Extracted after `llm-usage/adapters/postgres/pg-usage-query.ts` and
// `indexing/adapters/postgres/pg-conflict-admin.ts` independently
// implemented the identical base64-JSON `(timestamp, id)` composite keyset
// cursor (overfetch by `limit + 1`, sort DESC on `(sortKey, id)` because the
// timestamp column alone isn't unique) and started to drift — the former
// had grown a UUID-format check and full-precision timestamp handling the
// latter lacked (code-review finding). Each caller still owns its own
// cursor error type (module boundary — architecture rule 3): this codec
// throws one generic `MalformedCompositeCursorError`, and callers catch and
// rewrap into their own domain error.
//
// `sortKeyFieldName` is a caller-supplied JSON key (e.g. `"createdAt"`,
// `"detectedAt"`) rather than a codec-fixed name — each existing caller's
// opaque cursor already has its own wire shape in the wild (persisted only
// client-side, briefly, but still worth not silently reshaping), and
// parameterizing it costs nothing here.
export interface CompositeCursorFields {
  readonly sortKey: string;
  readonly id: string;
}

export class MalformedCompositeCursorError extends Error {
  constructor(readonly cursor: string) {
    super(`malformed composite cursor: ${JSON.stringify(cursor)}`);
    this.name = "MalformedCompositeCursorError";
  }
}

export function encodeCompositeCursor(sortKeyFieldName: string, sortKey: string, id: string): string {
  const payload: Record<string, string> = { [sortKeyFieldName]: sortKey, id };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

// `sortKey` must always be a parseable date/timestamp string — this codec is
// specifically for the timestamp-ordered keyset pattern, not an arbitrary
// composite cursor. `isValidId` lets a caller add its own id-format check
// (e.g. `pg-usage-query.ts`'s UUID pattern) without this shared codec
// needing to know what "id" means for every consumer.
export function decodeCompositeCursor(
  sortKeyFieldName: string,
  cursor: string,
  isValidId: (id: string) => boolean = () => true,
): CompositeCursorFields {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64").toString("utf8"));
  } catch {
    throw new MalformedCompositeCursorError(cursor);
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Record<string, unknown>)[sortKeyFieldName] !== "string" ||
    typeof (parsed as Record<string, unknown>)["id"] !== "string" ||
    Number.isNaN(Date.parse((parsed as Record<string, unknown>)[sortKeyFieldName] as string)) ||
    !isValidId((parsed as Record<string, unknown>)["id"] as string)
  ) {
    throw new MalformedCompositeCursorError(cursor);
  }
  const record = parsed as Record<string, unknown>;
  return { sortKey: record[sortKeyFieldName] as string, id: record["id"] as string };
}
