// Hand-written from the wire contract (spec-mcp-server.md); wire field names stay snake_case.
// Fields the contract leaves open (recurrence, epistemic_status, trust_tier, sensitivity) are typed
// loosely on purpose rather than inventing enums.
import type { ChunkRef, DocRef, EntityRef, FetchableRef, PropRef, Ref, SummaryRef } from "./ref.js";

export interface QueryContext {
  /** Explicit scopes replace the credential's defaults, never merge. */
  scopes?: string[];
  as_of?: string;
  environment?: string | null;
  region?: string | null;
  components?: string[];
  include_superseded?: boolean;
  include_expired?: boolean;
  /** `strict` only applies to search. */
  scope_mode?: "strict";
}

export interface SearchInput {
  query: string;
  query_context?: QueryContext;
  include_related?: boolean;
  limit?: number;
  cursor?: string;
  full_context?: boolean;
}

export interface FetchInput {
  query_context?: QueryContext;
}

export interface RelatedInput {
  entity_type?: string;
  depth?: number;
  rel_filter?: string[];
  query_context?: QueryContext;
  full_context?: boolean;
}

export interface FullFactContext {
  scopes: string[];
  asserted_at: string;
  effective_from: string | null;
  effective_until: string | null;
  recurrence?: unknown;
  epistemic_status: unknown;
  trust_tier: number;
  sensitivity: string;
  environment: string | null;
  region: string | null;
  components: string[];
}

export interface CompactFactContext {
  trust_tier: number;
  sensitivity: string;
  epistemic_status: unknown;
  scopes: string[];
}

export type FactContext = FullFactContext | CompactFactContext;

export interface ConflictFlag {
  conflicts_with: { ref: string };
  detected_at: string;
}

export interface RelatedEntity {
  ref: EntityRef;
  name: string;
  type: string;
  rel: string;
}

export interface SuggestedNext {
  action: "fetch" | "related";
  ref: string;
  reason: string;
}

export interface SearchResult {
  ref: FetchableRef;
  /** Preview, first 500 code points. Use fetch(ref) for the full text. */
  content: string;
  score: number;
  fact_context: FactContext | null;
  conflict_flag: ConflictFlag | null;
  related_entities?: RelatedEntity[];
  content_truncated: boolean;
  content_full_length: number;
  suggested_next: SuggestedNext[];
  unverified?: true;
  origin?: string;
  scope_match?: "project" | "group" | "global" | "note" | "other";
  injection_suspected?: true;
}

export interface SearchResponse {
  results: SearchResult[];
  in_scope_count?: number;
  evidence?: { level: "sufficient" | "weak" | "none" | "unknown"; reasons: string[] };
  next_cursor: string | null;
  has_more: boolean;
}

interface Marked {
  conflict_flag: ConflictFlag | null;
  unverified?: true;
  origin?: string;
  injection_suspected?: true;
}

export interface DocumentDetail extends Marked {
  ref: DocRef;
  title: string | null;
  source: string;
  source_url: string | null;
  content: string;
  updated_at: string;
}

export interface ChunkDetail extends Marked {
  ref: ChunkRef;
  document_ref: DocRef;
  content: string;
  fact_context: FullFactContext | null;
  summary: string | null;
}

export interface PropositionDetail extends Marked {
  ref: PropRef;
  chunk_ref: ChunkRef;
  document_ref: DocRef;
  content: string;
  fact_context: FullFactContext | null;
}

export interface SummaryDetail {
  ref: SummaryRef;
  level: number;
  content: string;
  member_refs: string[];
  injection_suspected?: true;
}

/** The fetch result type for a given ref prefix. */
export type FetchResult<R extends Ref> = R extends DocRef
  ? DocumentDetail
  : R extends ChunkRef
    ? ChunkDetail
    : R extends PropRef
      ? PropositionDetail
      : R extends SummaryRef
        ? SummaryDetail
        : never;

export interface EntitySummary {
  ref: EntityRef;
  name: string;
  type: string;
}

export interface RelatedEdge {
  entity: EntitySummary;
  rel: string;
  weight: number;
  path_depth: number;
  fact_context: FactContext | null;
}

export interface RelatedResponse {
  entity: EntitySummary;
  related: RelatedEdge[];
}

export type ProjectsResource =
  | { status: "ok"; projects: { name: string; enabled: boolean; scopes: string[] }[]; truncated: boolean }
  | { status: "unavailable"; reason: "projects_disabled" | "store_error" }
  | { status: "denied"; reason: "insufficient_access_level" };

export interface SourceEntry {
  source: string;
  label: string;
  enabled: boolean;
  documents: number;
  last_indexed_at: string | null;
  last_sync_at: string | null;
  /** `push`: the source receives content instead of pulling it. */
  sync_state: "ok" | "failing" | "quarantined" | "never_synced" | "unknown" | "push" | "undeclared";
  error_class: string | null;
  llm_enrichment: "on" | "off" | "mixed" | null;
  policy_tier: "project" | "container" | "tenant_default" | null;
}

export interface SourcesResponse {
  projects_enabled: boolean;
  /** `project: null` groups the sources no project owns. */
  projects: { project: string | null; enabled: boolean; sources: SourceEntry[] }[];
  totals: { sources: number; documents: number };
  /** The list the caller may read was cut at the server's cap. */
  truncated: boolean;
}

// ---- notes (REST, separate listener and credential) ----

export interface RememberInput {
  title: string;
  body: string;
  repo?: string;
  tags?: string[];
  /** Requires repo. */
  paths?: string[];
  /** Requires repo. */
  commit?: string;
  /** `<authorUuid>/<key>` refs of notes this one disputes. */
  disputes?: string[];
}

export interface RememberResult {
  status: "accepted";
  key: string;
  /** Indexing is async: the note is not searchable immediately. */
  expected_searchable_within_s: number;
  /** Present when the server tracks note visibility. */
  visibility?: "private" | "org" | "group";
  /** Set iff `visibility` is `group`. */
  group_id?: string;
  visibility_floor: string;
  next: string[];
}

export interface ForgetResult {
  status: "accepted";
  key: string;
}

export interface ForgetAllResult {
  status: "accepted";
  /** Deletes queued by this call: accepted, not yet gone. */
  requested: number;
  pending_dropped: number;
  /** True when the run stopped early: call forgetAll again to finish. */
  remaining?: true;
  retry_after_s?: number;
  suggested_next?: string[];
}

export interface NoteState {
  key: string;
  state: "indexed" | "pending" | "parked" | "absent";
  visibility?: "private" | "org" | "group";
  /** Set iff `visibility` is `group`. */
  group_id?: string;
  title?: string;
  updated_at?: string;
  reason?: string;
}

export interface NoteListItem {
  id: string;
  key: string;
  title: string;
  author: string;
  updated_at: string;
  visibility?: "private" | "org" | "group";
  /** Set iff `visibility` is `group`. */
  group_id?: string;
  /** The group's name, only when you are currently in that group. */
  group_name?: string;
}

export interface ListNotesInput {
  scope?: "mine" | "team";
  limit?: number;
  cursor?: string;
}

export interface NoteList {
  count_total: number;
  count_mine: number;
  cap_tenant: number;
  cap_author: number;
  items: NoteListItem[];
  has_more: boolean;
  cursor?: string;
  visibility_floor: string;
  suggested_next?: string[];
}
