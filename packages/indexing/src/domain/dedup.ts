// Pure ingest-dedup functions (docs/plans/plan-workstream-7.md A2, D4(d), D5, D11, D16).
// No I/O, no framework types (architecture rule 4). `node:crypto` only.

import { createHash } from "node:crypto";

import type { DedupDecision, DedupSourceLabel, DedupState, FingerprintInputs } from "./dtos.js";

/** Hex sha256 of the raw content: no normalization (D5), UTF-8 like the stored text. */
export function contentSha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * sha256 over `JSON.stringify` of an array of strings (uniquely decodable, A2).
 * The layer config is hashed whole (sorted entries), so a field added later flows in.
 * `chunkerId`/`buildId`/`salt` are opaque strings supplied by the composition root.
 */
export function computeIngestFingerprint(inputs: FingerprintInputs): string {
  const fields: string[] = [
    inputs.contentSha256,
    inputs.format,
    inputs.contextDefaults.sensitivity,
    JSON.stringify([...inputs.contextDefaults.scopes].sort()),
    String(inputs.contextDefaults.trustTier),
    inputs.assertedAt,
    inputs.embedderModel,
    JSON.stringify(Object.entries(inputs.layerConfig).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    inputs.chunkerId,
    inputs.buildId,
    inputs.salt,
  ];
  return createHash("sha256").update(JSON.stringify(fields), "utf8").digest("hex");
}

/**
 * `unchanged` iff the stamp is non-NULL and equals the incoming fingerprint, the stored row
 * equals the delivery (`rowMatches`, computed in Postgres, D11) and `chunkCount > 0` (D4(d)).
 * Precedence is fixed so `write_stored_row_mismatch` is only reachable for "same pipeline, row differs".
 */
export function decideDedup(incomingFingerprint: string, state: DedupState | null): DedupDecision {
  if (state === null) return { kind: "write", reason: "no_state" };
  if (state.ingestFingerprint === null) return { kind: "write", reason: "fingerprint_null" };
  if (state.ingestFingerprint !== incomingFingerprint) return { kind: "write", reason: "fingerprint_changed" };
  if (!state.rowMatches) return { kind: "write", reason: "stored_row_mismatch" };
  if (state.chunkCount <= 0) return { kind: "write", reason: "no_chunks" };
  return { kind: "unchanged", documentId: state.documentId, chunkCount: state.chunkCount };
}

const KNOWN_SOURCES: ReadonlySet<string> = new Set(["confluence", "github", "slack", "code", "webhook"]);

/** Closed metric label set (never a tenant or document id); anything unknown is `other`. */
export function bucketDedupSource(source: string): DedupSourceLabel {
  return KNOWN_SOURCES.has(source) ? (source as DedupSourceLabel) : "other";
}

/** `statement_timeout` bound for the lookup: integer in 1..10000 ms, else the default. */
export function clampDedupTimeoutMs(timeoutMs: number, fallbackMs: number): number {
  return Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 10_000 ? timeoutMs : fallbackMs;
}
