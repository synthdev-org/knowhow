// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module reaches enrichment/ only through
// these names, never by deep-importing a file under domain/ or adapters/.

export { COMPONENT_ALLOWLIST_RE, MAX_COMPONENT_LENGTH, MAX_COMPONENTS } from "./domain/component-normalization.js";
export { MAX_QUERY_REWRITES } from "./domain/ports.js";
export type {
  AnswerSynthesizer,
  ConflictJudge,
  ConflictJudgeFact,
  ConflictJudgment,
  Enricher,
  PageSynthesizer,
  QueryRewriter,
} from "./domain/ports.js";
export type {
  AnswerSynthesisInput,
  AnswerSynthesisResult,
  AnswerSynthesisSource,
  ChunkEnrichment,
  EntityExtraction,
  ExtractedContext,
  ExtractedEntity,
  ExtractedProposition,
  ExtractedRelationship,
  HypotheticalAnswerResult,
  InferredQueryContext,
  PageKind,
  PageSynthesisInput,
  PageSynthesisSource,
} from "./domain/dtos.js";
export { LlmEnricher } from "./adapters/llm/enricher.js";
export { AnswerSynthesisResponseShapeError } from "./adapters/llm/answer-synthesis.js";
export { ConflictJudgeResponseShapeError } from "./adapters/llm/conflict-judge.js";
export { Layer1ResponseShapeError } from "./adapters/llm/layer1-prefix-fusion.js";
export { Layer2ResponseShapeError } from "./adapters/llm/layer2-propositions.js";
export { Layer3EmptyClusterError, Layer3ResponseShapeError } from "./adapters/llm/layer3-raptor-summary.js";
export { Layer5ResponseShapeError } from "./adapters/llm/layer5-hyde.js";
export {
  PageSynthesisEmptySourcesError,
  PageSynthesisHtmlOutputError,
  PageSynthesisNotApplicableError,
  PageSynthesisResponseShapeError,
} from "./adapters/llm/page-synthesis.js";
