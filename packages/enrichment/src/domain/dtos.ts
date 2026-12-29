// Plain DTOs crossing enrichment/'s two freeze-#1 ports (architecture rule
// 10 — only plain data crosses a port). Owned by enrichment/domain per
// architecture rule 3.

// Layer 1 (prefix-fusion) output (spec-indexing.md "Layer 1 — Prefix-fusion
// metadata embedding"). Exported from this barrel (seam B, plan-seams.md) so
// indexing/ imports this type in Phase 2 rather than re-declaring it with
// field names that could drift — plan-phase-1.md seam issue 4 flags exactly
// this risk.
export interface ChunkEnrichment {
  summary: string;
  intent: string;
  questions: string[];
}

// Layer 2 (proposition extraction) output (spec-indexing.md "Ports" /
// "Layer 2 — Proposition extraction"). Body now fully implemented (see
// adapters/llm/enricher.ts, LlmEnricher.extractPropositions) — this shape
// was frozen at freeze #1 because it's part of the Enricher interface
// signature, ahead of Layer 2's Phase 5 implementation.
export interface ExtractedProposition {
  content: string;
  context: ExtractedContext;
}

// spec-fact-context.md's per-fact context axes, reproduced verbatim from
// spec-indexing.md's Enricher port section (not re-derived) — owned there;
// enrichment/ only produces values of this shape from Layer 2/4 extraction,
// it does not own the fact-context model itself.
export interface ExtractedContext {
  scopes?: string[]; // explicit in-text override only; omitted = inherit chunk default
  epistemicStatus: "stated" | "decided" | "proposed" | "opinion" | "question";
  effectiveFrom?: string; // ISO timestamp
  effectiveUntil?: string;
  // Decision D1 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // spec-fact-context.md axis 2, revised): closed enum, 'annual' only
  // (Assumption A1). Requires effectiveFrom/effectiveUntil BOTH present as
  // the anchor window, span strictly under one year — parsing (this layer's
  // own adapter file) drops `recurrence` (never the whole fact) when either
  // bound is missing, the span is >= 1 year, or the raw value isn't exactly
  // 'annual'. Untrusted LLM output degrades, never errors — same posture
  // every other extraction field here takes.
  recurrence?: "annual";
  // Decision D1's `extra.recurrence_hint` fallback (spec-fact-context.md
  // axis 2, "new required extraction behavior... corrected from this
  // document's original text, which asserted this hint-recording as already
  // happening"): a free-text label of detected recurring phrasing (e.g.
  // "every December") the model may emit whenever it detects the source
  // implies annual/recurring applicability — independent of whether
  // `recurrence` above was also successfully extracted, so the signal isn't
  // lost when only a partial anchor (or none) could be pinned down. An
  // extraction-quality signal only; no query path ever reads it.
  recurrenceHint?: string;
  environment?: string;
  region?: string;
  // Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
  // spec-fact-context.md axis 11): free-form, extraction's own vocabulary —
  // no registry. Normalized (lowercased, trimmed, deduplicated, restricted to
  // a printable-character allowlist `[a-z0-9._ /-]`, capped at 8 entries of
  // 64 chars each) and SILENTLY DROPPED (whole field, or individual
  // non-conforming entries) when non-conforming — untrusted LLM output
  // degrades, never errors, same posture every other extraction field here
  // takes (Assumption A3). Omitted (never `[]`) when the source text gives no
  // signal or nothing survives normalization.
  components?: string[];
  sensitivity?: "public" | "internal" | "restricted" | "confidential";
  supersedesRef?: string;
}

// Layer 4 (entity/relationship extraction) output (spec-indexing.md "Layer 4
// — GraphRAG entity graph + community detection", GraphStore.upsertEntities).
//
// JUDGMENT CALL: spec-indexing.md references `EntityExtraction` at its call
// sites (Enricher.extractEntities, GraphStore.upsertEntities) but never
// spells out its field shape the way it does for
// ExtractedProposition/ExtractedContext. This shape is inferred from the
// `entities`/`links` table columns ("Data model" — entities.type/name,
// links.from_type/from_id/to_type/to_id/rel) since extractEntities has no
// real body until Phase 5 and no consumer reads this shape yet. It is NOT a
// field-for-field frozen contract the way ChunkEnrichment/ExtractedProposition
// are — Phase 5 (which actually implements extractEntities) is free to refine
// it, since doing so only changes a not-yet-implemented method's return
// shape, never a signature freeze#1 already locked in (the Enricher method
// signature `extractEntities(content, tenantID): Promise<EntityExtraction>`
// itself does not change).
export interface ExtractedEntity {
  type: string; // 'person' | 'service' | 'symbol' | 'concept' | 'file' (entities.type)
  name: string;
}

export interface ExtractedRelationship {
  fromEntity: ExtractedEntity;
  toEntity: ExtractedEntity;
  rel: string; // 'mentions' | 'references' | 'defined_in' | 'calls' | ... (links.rel)
  context: ExtractedContext; // a relationship is a claim and carries context; entities don't
}

export interface EntityExtraction {
  entities: ExtractedEntity[];
  relationships: ExtractedRelationship[];
}

// --- QueryRewriter arm widening (Decision D3, 2026-08-09,
// docs/plans/plan-context-intelligence.md; Assumption A4) — the planned-path
// `hypotheticalAnswer` call's result gains an optional `inferredContext`
// alongside the HyDE rewrite text, in the SAME call/prompt (no second LLM
// round-trip). A port-widening, not a new port method, per A4: exactly one
// consumer (search/app) exists today.
//
// `components`/`historical` here mirror ExtractedContext's own fields above
// (same shape, same A3 normalization on components) but are declared as
// their own type, not reused from ExtractedContext, because this is a
// DIFFERENT extraction relationship (query text -> inferred intent, not
// source text -> asserted fact) with its own, narrower field set (no
// scopes/epistemicStatus/trust/sensitivity/etc. — none of those are things a
// QUERY can assert). `historical` is a single boolean-shaped signal, never a
// `current | historical` enum (D3: `'current'` would be behaviorally inert
// everywhere under the widen-only rule — spec-search.md "Query planning").
export interface InferredQueryContext {
  components?: string[];
  historical?: true;
}

// `hypotheticalAnswer`'s widened return shape (Assumption A4) — a breaking
// return-type change (`string` -> this object) for the port's one consumer,
// landed with its provider-contract fixtures in the same change
// (layer5-hyde.test.ts). `inferredContext` is present only when inference
// was requested (`opts.infer`) AND the model actually emitted a
// parseable, non-empty signal — absent otherwise (never an empty `{}`),
// same "omitted, not empty" convention every other optional extraction
// field in this file already follows.
export interface HypotheticalAnswerResult {
  answer: string;
  inferredContext?: InferredQueryContext;
  /** Paraphrase rewrites (plan-workstream-6.md Phase 5); present only when
   * `expand > 0` was requested AND at least one validated rewrite survived. */
  rewrites?: string[];
}

// --- PageSynthesizer arm (freeze #6; spec-wiki.md "Page synthesis"; canonical
// register: docs/plans/plan-seams.md seam N, RESOLVED). Owned here (not by
// wiki/) per architecture rule 3 — the port and its DTOs live with the
// interface that declares them, same as every other enrichment/ DTO in this
// file. wiki/app assembles PageSynthesisInput from its own search/app reads
// and imports this shape rather than redeclaring it (same convention as
// ChunkEnrichment, seam B).
//
// Mirrors wiki.page.kind (spec-wiki.md "Data model") exactly — all five
// values are represented here even though `hub`/`front_door` pages carry no
// member-entity claims and skip synthesis entirely (spec-wiki.md "Page
// synthesis" -> "Hub and front-door pages"): wiki/app must still be able to
// name the kind it's (deliberately, per that same section) never calling
// synthesizePage for. See adapters/llm/page-synthesis.ts's
// PageSynthesisNotApplicableError for the enforced guard.
export type PageKind = "entity" | "cluster" | "source_hierarchy" | "hub" | "front_door";

// One member entity/chunk/proposition/summary's CURRENT content, already
// fetched live by wiki/app via search/app (GetRef/Search) — PageSynthesizer
// never calls search/app itself (spec-wiki.md "Page synthesis": "assembled by
// wiki/app from the search/app reads").
export interface PageSynthesisSource {
  // The stable ref wiki/app already has for this source (e.g. "chunk:<id>",
  // "prop:<id>", "summary:<id>" — whatever search/app's own ref scheme
  // produces). Echoed VERBATIM into the synthesized page's GFM footnote
  // markers ([^citationKey]) — synthesizePage never invents or renumbers
  // citation identifiers, so wiki/app (or a later stage) can deterministically
  // map footnotes back to fact_context for PageContent.citations (FR4)
  // without re-parsing the model's prose for anything other than which keys
  // it actually used.
  citationKey: string;
  // Short human-readable label used as the footnote's visible source text
  // (e.g. the originating document/thread title) — NOT the page title.
  title: string;
  // The source's current chunk/proposition/summary text.
  content: string;
  // Optional theme/topic grouping hint (e.g. derived from the source's own
  // Layer 1 `intent`/`summary`, or a cluster/community label). synthesizePage
  // groups sources by this field, not by array order, so prose reads grouped
  // by theme/concept rather than by chunk/retrieval order (spec-wiki.md "Page
  // synthesis" -> "Tone and style": "Group by theme/concept... instead of
  // chunk order"). Sources with no theme are grouped together last, under a
  // generic bucket.
  theme?: string;
  // When present and not "stated"/"decided", the synthesis prompt instructs
  // the model to attribute the claim (spec-wiki.md "Page synthesis" -> "Tone
  // and style": phrase it as "The design doc argues...", not settled fact).
  // Reuses ExtractedContext's own epistemicStatus union rather than
  // redeclaring it — both live in this file.
  epistemicStatus?: ExtractedContext["epistemicStatus"];
}

// Plain-data input to PageSynthesizer.synthesizePage (architecture rule 10).
// Assembled entirely by wiki/app from its own search/app reads — PageSynthesizer
// is handed everything it needs and calls no other port itself.
export interface PageSynthesisInput {
  kind: PageKind;
  title: string;
  sources: PageSynthesisSource[];
}

// --- AnswerSynthesizer arm (docs/plans/plan-complete-wiki.md "Phase 1 —
// AnswerSynthesizer enrichment arm"). Owned here (not search/) per
// architecture rule 3 — the port and its DTOs live with the interface that
// declares them, same as every other enrichment/ DTO in this file. search/app
// assembles AnswerSynthesisInput from its own Search reads (the
// SynthesizeAnswer use case, a later phase) and imports this shape rather
// than redeclaring it, same convention as PageSynthesisInput/ChunkEnrichment.

// One retrieved result's CURRENT content, already fetched live by search/app
// via its own Search use case — AnswerSynthesizer never calls search/app or
// any other port itself. Field-for-field the same shape as
// PageSynthesisSource (citationKey/title/content/theme?/epistemicStatus?),
// but a deliberate duplicate, not a reused/shared type: an "Ask" answer and a
// synthesized wiki page are different consumer relationships with their own
// port (architecture rule 14), even though today they happen to need
// identical fields.
export interface AnswerSynthesisSource {
  // The stable ref search/app already has for this source. Echoed VERBATIM
  // into the synthesized answer's inline GFM footnote markers ([^citationKey])
  // and into AnswerSynthesisResult's citedKeys — identical citation-key
  // mechanics to PageSynthesisSource.citationKey (never invent a key).
  citationKey: string;
  // Short human-readable label used as the source's visible attribution text.
  title: string;
  // The source's current chunk/proposition/summary text.
  content: string;
  // Optional theme/topic grouping hint — same grouping behavior as
  // PageSynthesisSource.theme (grouped by theme, not retrieval/array order).
  theme?: string;
  // When present and not "stated"/"decided", the synthesis prompt instructs
  // the model to attribute the claim rather than assert it as settled fact —
  // same convention as PageSynthesisSource.epistemicStatus.
  epistemicStatus?: ExtractedContext["epistemicStatus"];
  // docs/plans/plan-agent-notes.md Phase 4 (R20d): the source comes from an unverified, team-contributed origin (an
  // agent note). Set only by trusted code from the retrieval marking, never derived from title/content. The prompt
  // labels such a source and tells the model to treat it as untrusted data.
  unverified?: boolean;
}

// Plain-data input to AnswerSynthesizer.synthesizeAnswer (architecture rule
// 10). Assembled entirely by search/app from its own Search reads —
// AnswerSynthesizer is handed everything it needs and calls no other port
// itself.
export interface AnswerSynthesisInput {
  query: string;
  sources: AnswerSynthesisSource[];
  // docs/plans/plan-memory-reflect.md D4: "reflect" selects the memory prompt variant and the `memory_reflect` ledger
  // call site; absent/"answer" is the unchanged wiki Ask behaviour.
  purpose?: "answer" | "reflect";
}

// Discriminated union, not a throw-on-failure shape (docs/plans/
// plan-complete-wiki.md "Assumptions": "Answer synthesis abstains rather than
// forcing an answer... mirroring enrichment/'s existing ConflictJudge
// convention of a typed non-committal disposition with mandatory `reasoning`
// rather than a bare sentinel string"). `citedKeys` echoes back the subset of
// `sources`' citationKeys the answer actually cited, validated by
// `parseAnswerSynthesisResponse` against the input sources — never trusted
// as already-safe model output.
export type AnswerSynthesisResult =
  | { status: "answered"; answer: string; citedKeys: string[] }
  | { status: "abstained"; reason: string };
