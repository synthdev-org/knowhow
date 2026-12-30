// Split out of dtos.ts (Codacy file-size limit); dtos.ts re-exports everything here, so import paths are unchanged.
import type { ContextDefaults, DocumentVisibility } from "./dtos.js";

// ---------------------------------------------------------------------------
// Ingest dedup (docs/plans/plan-workstream-7.md Phase 3). Indexing-internal.
// ---------------------------------------------------------------------------

/** What the delivery looks like, built from the post-`mapInputToDocument` document (A4). */
export interface DedupIncoming {
  contentSha256: string;
  title: string | null;
  sourceUrl: string | null;
  metadata: Record<string, unknown>;
  /** Effective visibility/owner of the delivery; the stored row must equal them to be skipped. */
  visibility?: DocumentVisibility;
  ownerSubject?: string | null;
  /** plan-memory-groups.md: required when visibility is `group`, rejected otherwise. */
  groupId?: string | null;
}

/** Plain-data lookup result (rule 10); `rowMatches` is computed inside Postgres (D11). */
export interface DedupState {
  documentId: string;
  ingestFingerprint: string | null;
  rowMatches: boolean;
  chunkCount: number;
}

export interface FingerprintInputs {
  contentSha256: string;
  format: string;
  contextDefaults: ContextDefaults;
  assertedAt: string;
  embedderModel: string;
  /** Whole resolved `EnrichmentLayerDefaults` (flat object of primitives); hashed entirely so a later field flows in. */
  layerConfig: object;
  chunkerId: string;
  salt: string;
  /** The policy-matching container; a different/added key can change the effective policy, so it must invalidate a stamp. */
  containerKey?: string;
  /** Hashed only when private (old stamps stay valid); a flip or an owner change invalidates the stamp. */
  visibility?: DocumentVisibility;
  ownerSubject?: string | null;
  /** plan-memory-groups.md: required when visibility is `group`, rejected otherwise. */
  groupId?: string | null;
  /** Hashed only when set, so a (re-)share is never dedup-skipped. */
  sharedBy?: string | null;
  sharedAt?: string | null;
}

export type DedupWriteReason = "no_state" | "fingerprint_null" | "fingerprint_changed" | "stored_row_mismatch" | "no_chunks";

export type DedupDecision =
  | { kind: "unchanged"; documentId: string; chunkCount: number }
  | { kind: "write"; reason: DedupWriteReason };

export type DedupSourceLabel = "confluence" | "github" | "slack" | "code" | "webhook" | "notion" | "other";

/** `indexing_dedup_total` decision label. */
export type DedupOutcomeDecision =
  | "write_no_state"
  | "write_fingerprint_null"
  | "write_fingerprint_changed"
  | "write_stored_row_mismatch"
  | "write_no_chunks"
  | "shadow_would_skip"
  | "unchanged_skip"
  | "write_touch_missed"
  | "error_open";

export type DedupStampOutcome = "stamped" | "policy_unresolved" | "degraded" | "supersession_pending" | "graph_pending" | "error" | "none";

/** One per delivery, emitted by the composition-root callback (A3). Phase 3 defines the type only. */
export interface DedupOutcome {
  decision: DedupOutcomeDecision;
  stamp: DedupStampOutcome;
  source: DedupSourceLabel;
  errorClass?: "timeout" | "other";
  /** UTF-8 byte length of `document.content` (D12 avoided-work proxy). */
  contentBytes: number;
  /** Wall seconds of `getDedupState` including pool wait (D14); absent when no lookup ran. */
  lookupSeconds?: number;
}
