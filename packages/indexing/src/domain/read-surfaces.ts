// Registry of every read-port method and how it must treat the viewer (spec-shared-memory.md finding 1).
// V = applies the viewer predicate itself; D = derived only (reads rows already gated, or built only from `org`
// documents; takes the viewer for a uniform contract); W = writer side (no viewer, never a member-facing read).
// `satisfies Record<keyof Port, ...>` makes a new port method a compile error until it is classified here, and
// the leak law enumerates these registries instead of a hand list.
import type { BeliefDocumentLookup, DocumentCatalog, HitSourceLookup, IndexQuery, NoteCorpusReader } from "./ports.js";

export type ReadSurfaceClass = "V" | "D" | "W";

export const INDEX_QUERY_SURFACE = {
  searchCandidates: "V",
  getDetail: "V",
  getAggregateDetail: "V",
  resolveEntity: "D",
  neighbors: "D",
  relatedEntitiesFor: "V",
  listDocuments: "V",
  listEntities: "D",
  listSummaries: "D",
  listCommunities: "D",
  listLinks: "D",
} as const satisfies Record<keyof IndexQuery, ReadSurfaceClass>;

export const DOCUMENT_CATALOG_SURFACE = {
  count: "V",
  countAll: "W",
  countByVisibility: "W",
  exists: "V",
  find: "V",
  findContent: "V",
  list: "V",
  listExpired: "W",
  listGroupNotes: "W",
} as const satisfies Record<keyof DocumentCatalog, ReadSurfaceClass>;

export const HIT_SOURCE_LOOKUP_SURFACE = {
  lookup: "V",
} as const satisfies Record<keyof HitSourceLookup, ReadSurfaceClass>;

// Writer-side corpus reads for the observations job (P5-D4/D5): no viewer, private rows with body, never member-facing.
export const NOTE_CORPUS_READER_SURFACE = {
  listCorpus: "W",
} as const satisfies Record<keyof NoteCorpusReader, ReadSurfaceClass>;

export const BELIEF_DOCUMENT_LOOKUP_SURFACE = {
  listBeliefs: "W",
} as const satisfies Record<keyof BeliefDocumentLookup, ReadSurfaceClass>;
