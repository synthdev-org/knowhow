// Barrel (architecture rule 14 - a module's importable surface is exactly its declared exports).
// Phase 1 surface: deterministic evidence only. Nothing here is wired into apps/server yet.

export { BuildDeterministicEvidence, type BuildDeterministicEvidenceDeps, type EvidenceBundle, type EvidenceCollection } from "./app/build-deterministic-evidence.js";
export { ConsoleStructuredLog } from "./adapters/logging/console-structured-log.js";
export type { StructuredLog } from "./domain/ports.js";

export type {
  CandidateIdiom,
  EvidenceFile,
  ExtractFrameworksResult,
  FrameworkEvidence,
  FrameworkKind,
  IdiomMember,
  IdiomShapeType,
  LayerEdge,
  LayeringPair,
  LayeringResult,
  MeasuredItem,
  PackageGraph,
  RepoFile,
} from "./domain/dtos.js";
export { checkClaimScope, checkDirectionClaim, MOST_MIN_SHARE, SOME_MIN_SHARE, type Quantifier, type ScopedClaim, type ScopeVerdict } from "./domain/claim-scope.js";
export {
  measureCompositionRoot,
  measureConfigNamespacing,
  measureDataOwnership,
  measureFileConventions,
  measureInterfacePlacement,
  measureTestConventions,
  MIN_ROLE_UNITS,
} from "./domain/extract-measured.js";
export {
  classifyPackageImports,
  computePackageGraph,
  measureImportBoundary,
  packageEdgesFrom,
  workspacePackagesFrom,
  type PackageImport,
  type WorkspacePackage,
} from "./domain/workspace-packages.js";
export { extractFrameworks } from "./domain/extract-frameworks.js";
export { computeLayering, isTestPath, layerOf, packageOf, packageRootsFrom } from "./domain/layering.js";
export { groupStructuralIdioms, MIN_IDIOM_MEMBERS, type AnalyzedFile } from "./domain/group-structural-idioms.js";
export { isSensitivePath } from "./domain/sensitive-names.js";
export {
  ENTROPY_MIN_BITS,
  KNOWN_SECRET_PATTERNS,
  mergeRedactionCounts,
  redact,
  REDACTED,
  type RedactionCounts,
  type RedactionResult,
  type SecretPattern,
} from "./domain/redaction.js";
export { MAX_LINE_CHARS, MAX_STRING_CHARS, STAGE_TIMEOUT_MS, type SkippedTooLarge } from "./domain/caps.js";

// Phase 2 surface: publication, protective reconcile, purge, and the run-state store (plan Phase 2).
export { PublishProfile, type PublishOutcome, type PublishProfileDeps, type PublishProfileInput } from "./app/publish-profile.js";
export { ReconcileProfiles, type ReconcileProfilesDeps, type TenantReconcileSummary } from "./app/reconcile-profiles.js";
export { PurgeProfiles, type PurgeProfilesDeps, type PurgeProfilesInput, type PurgeTenantResult } from "./app/purge-profiles.js";
export { PgConventionRunStore, type PgConventionRunStoreDeps } from "./adapters/postgres/pg-convention-run-store.js";
export type { PgPool, PgPoolClient, TenantPoolMap } from "./adapters/postgres/pg-pool.js";
export { NOOP_METRICS, type ConventionRunPatch, type ConventionRunRecord, type ConventionRunStore, type ConventionsMetrics, type RunStatus } from "./domain/ports.js";
export { PROFILE_SOURCE, profileSourceId } from "./domain/profile-identity.js";
export { renderProfile, safeText, DERIVED_STATEMENT, MAX_SUMMARY_LINES, type ProfileEvidence, type RenderedProfile } from "./domain/render-profile.js";

// Phase 2 step B surface: the protective reconcile's scheduler and the operator health numbers.
export { ReconcileScheduler, type ReconcileSchedulerOptions, type ScheduleTick } from "./adapters/scheduler/reconcile-scheduler.js";
export { measureProfileHealth, type ProfileHealth } from "./app/measure-profile-health.js";

// System-rendered claims (PRD R39-R42; plan Phase 3): the system owns every fact, a model only selects and labels.
export { strongestQuantifier } from "./domain/claim-scope.js";
export {
  claimSubjectsFrom,
  directionId,
  renderClaim,
  renderDirectionClaim,
  subjectId,
  type ClaimEvidence,
  type ClaimKind,
  type ClaimQuantifier,
  type ClaimSubject,
  type ExampleKind,
  type LayeringScope,
  type RenderedClaim,
} from "./domain/render-claim.js";
export { MIN_PACKAGES, MIN_UNANIMOUS_UNITS, MIN_UNITS, suppressVacuousItems, type SuppressedSubject, type VacuityReason } from "./domain/suppress-vacuous-items.js";
export { defaultSelection, informativenessScore, MAX_PER_KIND_DEFAULT, rankClaims } from "./domain/claim-informativeness.js";
export {
  citedIdentifiers,
  FORBIDDEN_DIRECTION_WORDS,
  FORBIDDEN_QUANTIFIER_WORDS,
  guardModelText,
  MAX_HOW_TO_FOLLOW_CHARS,
  MAX_NAME_CHARS,
  MAX_SELECTED_ITEMS,
  type ConventionSelection,
  type ConventionSelectionEntry,
  type GuardReason,
  type GuardResult,
} from "./domain/convention-selection.js";
export { assembleProfileClaims, DEFAULT_NAMES, type AssembledClaims, type ProfileClaim, type RejectedSelection } from "./app/assemble-profile-claims.js";

// Deterministic generation (plan Phase 3 as shipped; the LLM selection layer is deferred): evidence -> PublishProfile, no model call.
export { GenerateProfile, type GenerateContainerResult, type GenerateOutcome, type GenerateProfileDeps, type GenerateProfileInput } from "./app/generate-profile.js";

// Scheduled deterministic generation (plan Phase 4): the trigger decision, the guarded run, and its scheduler.
export { shouldRegenerate, type RegenerateDecision, type RegenerateInput, type RegenerateReason, type SkipReason } from "./domain/should-regenerate.js";
export { RunConventions, type HeartbeatTimer, type ManualRunOptions, type RunConventionsDeps, type RunDetail, type RunOutcome, type RunResult } from "./app/run-conventions.js";
export { GenerationScheduler, type GenerationSchedulerOptions } from "./adapters/scheduler/generation-scheduler.js";
export { FAILED_RETRY_BACKOFF_MS, HEARTBEAT_MS, LEASE_MS, MIN_REGENERATE_INTERVAL_MS, REGENERATE_CHANGE_SHARE, RUN_TIMEOUT_MS } from "./domain/caps.js";

// Propose-and-Measure (decision log 2026-12-19; offline experiment only, nothing here is wired into apps/server): a model proposes
// integer-indexed hypotheses over a vocabulary sheet, the system measures, gates and renders them; no model text reaches a claim.
export { buildHypothesisCorpus, externalName, nameSuffix, type CorpusClass, type CorpusFile, type HypothesisCorpus, type ImportTarget } from "./domain/hypothesis-corpus.js";
export { buildHypothesisSheet, isSheetName, MAX_SHEET_NAME_CHARS, MIN_SHEET_FILES, type HypothesisSheet, type SheetEntry, type SheetRole } from "./domain/hypothesis-sheet.js";
export {
  canonicalHypothesis,
  hypothesisHash,
  hypothesisItemId,
  POLARITIES,
  PREDICATE_OPS,
  PROVENANCES,
  REF_TYPES,
  SCOPE_KINDS,
  SYMBOL_KINDS,
  type Hypothesis,
  type HypothesisPredicate,
  type HypothesisScope,
  type Polarity,
  type PredicateOp,
  type Provenance,
  type ScopeKind,
  type SymbolKindName,
  type TargetRef,
} from "./domain/hypothesis.js";
export { MAX_HYPOTHESES_PER_RESPONSE, parseProposal, type EnvelopeReason, type ParsedProposal, type ParseReason } from "./domain/hypothesis-parse.js";
export { evaluateHypothesis, type Evaluation } from "./domain/evaluate-hypothesis.js";
export {
  describeHypothesis,
  describeScope,
  isDiscoverable,
  MAX_HYPOTHESIS_CLAIMS,
  measureHypothesis,
  MIN_HYPOTHESIS_UNITS,
  MIN_LIFT,
  MIN_TARGET_OCCURRENCES,
  renderHypothesisClaim,
  selectHypothesisClaims,
  type HypothesisRejection,
  type MeasuredHypothesis,
} from "./domain/hypothesis-claims.js";
export { buildPrompt, promptTemplate, promptTemplateHash, PROMPT_VARIANTS, renderSheet, roundResults, type PromptVariant, type RoundResult } from "./domain/hypothesis-prompt.js";
export type { ConventionHypothesisProposer, HypothesisProposalRequest, HypothesisProposalResponse } from "./domain/ports.js";
export { DEFAULT_CALL_TIMEOUT_MS, MineHypotheses, type MineFailure, type MineHypothesesDeps, type MineHypothesesInput, type MineHypothesesResult } from "./app/mine-hypotheses.js";
export { composeArm1Claims, type Arm1Composition } from "./app/compose-arm1.js";
export { unitRootsFrom } from "./domain/workspace-packages.js";
