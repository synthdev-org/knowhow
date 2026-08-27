// Shared timestamp normalization for identity/'s Postgres adapters
// (code-review finding: toIso was duplicated verbatim in pg-oauth-client-
// store.ts, pg-oauth-client-lister.ts, pg-webhook-token-lister.ts, and
// pg-api-key-lister.ts). node-pg returns timestamptz columns as Date by
// default; normalize to ISO 8601 either way (mirrors indexing/'s and
// wiki/'s own convention).

export function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

export function toIsoOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIso(value);
}
