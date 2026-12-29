// Pure ingest-dedup functions (docs/plans/plan-workstream-7.md A2, D4(d), D5, D11).
// No I/O, no framework types (architecture rule 4). `node:crypto` only.

import { createHash } from "node:crypto";

import { normalizeContainerKey } from "./container-indexing-policy.js";
import type { DedupDecision, DedupSourceLabel, DedupState, FingerprintInputs } from "./dtos.js";

/** Hex sha256 of the raw content: no normalization (D5), UTF-8 like the stored text. */
export function contentSha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Appended only when private, or only for a group row, so org/absent documents keep their existing stamps; a share/unshare, owner change or retarget (identical text) must not dedup-skip. */
function visibilityFingerprintFields(inputs: FingerprintInputs): string[] {
  const owner = inputs.ownerSubject ?? "";
  if (inputs.visibility === "private") return ["private", owner];
  return inputs.visibility === "group" ? ["group", owner, inputs.groupId ?? ""] : [];
}

const present = (v: string | null | undefined): boolean => (v ?? "") !== "";

/** Appended only when stamped, so unshared documents keep their stamps; a re-share (new sharedAt) must write. */
function shareStampFingerprintFields(inputs: FingerprintInputs): string[] {
  return present(inputs.sharedBy) || present(inputs.sharedAt) ? ["shared", inputs.sharedBy ?? "", inputs.sharedAt ?? ""] : [];
}

/**
 * sha256 over `JSON.stringify` of an array of strings (uniquely decodable, A2).
 * The layer config is hashed whole (sorted entries), so a field added later flows in.
 * `chunkerId`/`salt` are opaque strings supplied by the composition root.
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
    // Append-only-when-meaningful (review pass 4 #1): `llmEnrichment: true` is today's behaviour and is
    // NOT hashed, so every stamp written before the policy field existed stays valid; only `false` adds a marker.
    JSON.stringify(Object.entries(inputs.layerConfig).filter(([k, v]) => !(k === "llmEnrichment" && v === true)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    inputs.chunkerId,
    inputs.salt,
  ];
  // Appended only when non-empty after trim (same normalisation as storage/policy), so key-less documents keep their existing stamps.
  const containerKey = normalizeContainerKey(inputs.containerKey);
  if (containerKey !== undefined) fields.push(containerKey);
  fields.push(...visibilityFingerprintFields(inputs), ...shareStampFingerprintFields(inputs));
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

/** Exported (via the barrel) only so apps/server's guard test can pin accounts' INDEXING_POLICY_SOURCES to it. */
export const KNOWN_SOURCES: ReadonlySet<string> = new Set(["confluence", "github", "slack", "code", "webhook", "notion"]);

/** Closed metric label set (never a tenant or document id); anything unknown is `other`. */
export function bucketDedupSource(source: string): DedupSourceLabel {
  return KNOWN_SOURCES.has(source) ? (source as DedupSourceLabel) : "other";
}

/** `statement_timeout` bound for the lookup: integer in 1..10000 ms, else the default. */
export function clampDedupTimeoutMs(timeoutMs: number, fallbackMs: number): number {
  return Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 10_000 ? timeoutMs : fallbackMs;
}
