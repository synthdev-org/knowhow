// Shared internal SQL fragment for inserting one `embeddings` row — reused
// by `PgVectorStore.upsert` (a standalone write, resolving its own
// transaction) and `PgDocumentStore.writeDocument` (already inside its own
// single write transaction, per plan-phase-2.md's "Compute-then-persist
// ordering"). JUDGMENT CALL: `plan-phase-2.md`'s "DocumentStore" section
// says "`VectorStore.upsert` is called INSIDE `DocumentStore`'s single write
// transaction" — but `VectorStore`'s public port method
// (docs/plans/plan-phase-2.md / domain/ports.ts) takes only plain
// tenantID/sourceType/sourceId/embedding/model args, with no way to hand it
// an already-open connection, and it does its own resolve-then-acquire
// internally. Calling the public port method from inside
// `PgDocumentStore.writeDocument`'s transaction would therefore open a
// SECOND connection/transaction nested inside the first — not "inside the
// same transaction" at all, and a real risk of a deadlock/connection-pool
// exhaustion under load. Instead, this file factors out the one INSERT
// statement both adapters need into a plain function that takes an
// already-open `PgConnection`: `PgVectorStore.upsert` wraps it with its own
// `withTenantScopedConnection`; `PgDocumentStore.writeDocument` calls it
// directly with the client it already holds. This satisfies the plan's
// intent (one shared INSERT, "these two classes are tightly coupled by
// design") without nesting two live transactions. This function is a
// private implementation detail of these two adapter classes, not itself a
// port or a barrel export.

import type { PgConnection } from "./pg-pool.js";

export type EmbeddingSourceType = "chunk" | "proposition" | "summary" | "community";

const INSERT_EMBEDDING_SQL = `
  INSERT INTO embeddings (tenant_id, source_type, source_id, embedding, model)
  VALUES ($1, $2, $3, $4, $5)
`;

/**
 * Formats a JS number array as the bracketed string literal the `vector`
 * column type expects over the wire (e.g. `"[0.1,0.2,0.3]"`). `pg` has no
 * built-in type mapping for pgvector's `vector` column — passing a plain JS
 * array would serialize as a Postgres array literal (`{0.1,0.2,0.3}`), which
 * `vector` does not accept — so this formats it explicitly rather than
 * relying on any implicit driver coercion.
 */
export function pgVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(",")}]`;
}

/**
 * The inverse of `pgVectorLiteral` — parses a `vector` column's wire
 * representation back into a plain `number[]`. `pg` has no built-in type
 * mapping for pgvector's `vector` OID, so an unrecognized-type column comes
 * back as the driver's raw text-protocol string (the same bracketed literal
 * `pgVectorLiteral` writes, e.g. `"[0.1,0.2,0.3]"`) rather than already
 * being parsed — this is the first adapter in the package that reads a
 * `vector` column back OUT as a value (every prior adapter only ever wrote
 * one, or used it opaquely inside a SQL expression like `<=>`), so this
 * function didn't need to exist until RAPTOR's `RaptorStore` (Layer 3, this
 * stage) started loading embeddings back into JS to feed UMAP/GMM.
 */
export function parseVectorLiteral(raw: string): number[] {
  const inner = raw.slice(1, -1);
  if (inner === "") {
    return [];
  }
  return inner.split(",").map((value) => Number(value));
}

export async function insertEmbeddingRow(
  client: PgConnection,
  tenantID: string,
  sourceType: EmbeddingSourceType,
  sourceId: string,
  embedding: number[],
  model: string,
): Promise<void> {
  await client.query(INSERT_EMBEDDING_SQL, [
    tenantID,
    sourceType,
    sourceId,
    pgVectorLiteral(embedding),
    model,
  ]);
}
