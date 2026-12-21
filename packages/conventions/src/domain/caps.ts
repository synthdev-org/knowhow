// Stage caps (docs/plans/plan-codebase-conventions.md Phase 1; PRD R30). Redaction, the entropy scan
// and extraction run on the main loop, which `withTimeout` cannot interrupt, so every string and
// batch is size-capped BEFORE any pattern runs. Exceeding a cap yields `skipped_too_large`.

/** A single line longer than this is never scanned (also bounds every regex below). */
export const MAX_LINE_CHARS = 4_000;
/** A whole string (one file's text) longer than this is never scanned. */
export const MAX_STRING_CHARS = 1_000_000;
/** Bytes read per `readContentBatch` call. */
export const BATCH_BYTES = 8 * 1024 * 1024;
/** Source ids per `readContentBatch` call (the reader allows 500). */
export const BATCH_FILES = 200;
/** Files considered per container (the reader's own ceiling is 20,000). */
export const MAX_FILES = 5_000;
/** Total content bytes held for parsing and resolution per container. */
export const MAX_TOTAL_BYTES = 96 * 1024 * 1024;
/** Whole deterministic stage, via `withTimeout`. The documented 60 s target is a measured run, not this bound. */
export const STAGE_TIMEOUT_MS = 180_000;
/** Measured items one measure module may contribute (plan-conventions-pattern-catalog.md Phase 1); a module's own `maxItems` may only lower it. */
export const MAX_ITEMS_PER_MODULE = 50;
/** Items each legacy extractor group may keep; replaces the old single id-sorted cut of 300 over all of them. */
export const MAX_ITEMS_PER_LEGACY_MODULE = 100;
/** Measured items kept per bundle after the per-module quotas (a fair trim: the largest module gives up its last ids first). */
export const MAX_MEASURED_ITEMS = 600;
/** Characters read from one infrastructure file (Dockerfile, compose, Terraform, workflow); longer files are skipped whole (reserved for the Phase 4 modules). */
export const MAX_INFRA_FILE_CHARS = 200_000;
/** ADR markdown files read for content (reserved for the Phase 4 `adr-content` module). */
export const MAX_ADR_FILES = 200;
/** Signals one pattern may cite (reserved for the Phase 5 pattern engine). */
export const MAX_PATTERN_SIGNALS = 12;
/** Per-file parse budget handed to the off-loop parser, in microseconds. */
export const PARSE_TIMEOUT_MICROS = 5_000_000;

export interface SkippedTooLarge {
  outcome: "skipped_too_large";
  /** What was skipped (a path, or a stage name). Never content. */
  subject: string;
  reason: "line" | "string" | "batch" | "files" | "bytes";
}

/** Per-call bound on the container sensitivity read (publish and reconcile). */
export const SENSITIVITY_TIMEOUT_MS = 10_000;
/** Per-call bound on one profile write (`indexDocument` embeds) during a reconcile re-stamp. */
export const RESTAMP_TIMEOUT_MS = 60_000;
/** Re-stamps attempted per reconcile tick for one tenant; an unsafe one beyond it is unpublished, never deferred. */
export const MAX_RESTAMPS_PER_TICK = 25;
/** A container must be absent from this many consecutive trusted listings before its profile is removed (R16). */
export const MISSING_CYCLES_TO_REMOVE = 2;
/** An empty listing while profiles exist is trusted only after this many consecutive such cycles. */
export const EMPTY_LISTING_CYCLES_TO_TRUST = 2;
/** Profile rendering bounds: a profile is one small document (plan decision 1). */
export const MAX_RENDERED_FRAMEWORKS = 40;
export const MAX_RENDERED_STRING = 160;

// --- Scheduled generation (plan Phase 4, deterministic; the token budget and daily cap are RESERVED for the deferred LLM layer and are
// deliberately not implemented: nothing is sent to a model, so there is nothing to meter).
/** Share of a container's files whose content changed (added, removed or edited) since the last generation that justifies a rerun. */
export const REGENERATE_CHANGE_SHARE = 0.05;
/** A container is regenerated for content or manifest drift at most this often. */
export const MIN_REGENERATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** After a failed or timed-out attempt, wait this long before the next non-manual attempt on the same container. */
export const FAILED_RETRY_BACKOFF_MS = 60 * 60 * 1000;
/** Wall-clock bound on one container run (evidence stage 3 min + publish embeds), via `withTimeout`; a timed-out run never publishes. */
export const RUN_TIMEOUT_MS = 10 * 60 * 1000;
/** A `running` row whose lease is older than this is stuck; the owning run renews it every HEARTBEAT_MS, so a slow run is never reclaimed. */
export const LEASE_MS = 2 * 60 * 1000;
export const HEARTBEAT_MS = 30 * 1000;
/** Per-file content hashes are stored truncated: enough to detect change, small enough for a 5,000-file row. */
export const SOURCE_HASH_CHARS = 16;

// --- Sourced rules (docs/plans/plan-conventions-sourced-rules.md R8). Assumptions the owner may change before the Phase 5 freeze.
/** Rule-source files read per container. */
export const MAX_RULE_SOURCE_FILES = 300;
/** Units one file may contribute (a rule-set config over it contributes none). */
export const MAX_UNITS_PER_FILE = 40;
/** Candidates per container before ordering. */
export const MAX_RULE_CANDIDATES = 500;
/** A quote longer than this after N1 is abstained, never truncated (R2). */
export const MAX_RULE_CHARS = 300;
/** Lines one quote may span. */
export const MAX_RULE_SPAN_LINES = 5;
/** A markdown block (paragraph or list item) longer than this is not scanned: bounds the sentence splitter. */
export const MAX_RULE_BLOCK_CHARS = 20_000;

// --- Sourced rules, Phase 2 (verify, rank, render). Assumptions the owner may change before the Phase 5 freeze.
/** Fewest units a shape's population needs: below it the predicate cannot meaningfully fail and the rule is abstained `vacuous` (R15). */
export const MIN_RULE_POPULATION = 3;
/** Distinct backticked tokens the token-scan shapes (S2/S3) will scan per container; later rules stay documented-only. */
export const MAX_SHAPE_TOKENS = 40;
/** Evidence examples (exceptions) kept per item (R14). */
export const MAX_RULE_EVIDENCE_EXAMPLES = 5;
/** Default and ceiling for CONVENTIONS_RULES_MAX (R21). */
export const DEFAULT_RULES_MAX = 30;
export const MAX_RULES_CEILING = 50;
/** The rendered rules section never exceeds this many characters (R21: "one short section" is a size property). */
export const MAX_RULES_SECTION_CHARS = 6000;
