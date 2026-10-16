// QueryPlanner + QueryClassifier (spec-search.md "Query planning (the
// Strategy)"; docs/plans/plan-phase-4.md "B. The search/ Search pipeline",
// stage 1 — pure, no I/O).
//
// The RULE is normative (spec-indexing.md Layer 5's "When to apply", restated
// in spec-search.md decision log #11): symbol-like input ⇒ raw embedding,
// never HyDE. The MECHANISM is deliberately swappable behind the
// `QueryClassifier` interface — today it has exactly one real caller
// (`QueryPlanner`) and one real implementation (`RuleBasedClassifier`), but
// architecture.md's own extensibility test ("could this be swapped later
// without a rewrite?") says yes for a future learned/ML classifier
// (spec-search.md decision log #11, "Open decisions"), so the seam is drawn
// now rather than left as a hardcoded `if` inside `QueryPlanner`.
//
// `QueryClassifier` is search/domain-INTERNAL — not a cross-module port
// (spec-search.md's own framing) — so it is exported from this module's
// barrel like any other domain type, not treated as a port crossing a module
// boundary.

export interface QueryClassification {
  // Code-like tokens (namespace/scope resolution, function-call syntax,
  // dotted/path access, camelCase/snake_case identifiers) ⇒ true. Normative
  // consequence: QueryPlanner picks the "raw" embed strategy, never HyDE.
  isSymbolLike: boolean;
  // Interrogative lead word or a trailing "?" ⇒ true. Feeds RankingPolicy's
  // single permitted question-status zero (spec-search.md "Ranking model" —
  // "the query plan classified the query itself as
  // question-shaped-seeking-questions").
  isQuestionShaped: boolean;
  // Retrieval-cost route (workstream 6, D2). Optional: an alternate
  // classifier or test fake that omits it is read as "standard".
  route?: QueryRoute;
}

export interface QueryClassifier {
  classify(queryText: string): QueryClassification;
}

export type EmbedStrategy = "raw" | "hyde";

export type QueryRoute = "lookup" | "standard" | "complex";

export interface QueryPlan {
  strategy: EmbedStrategy;
  isSymbolLike: boolean;
  // Carried verbatim into RankingPolicy's RankingContext as
  // `isQuestionSeekingQuery` — spec-search.md's "question-shaped-seeking-
  // questions" is, in this MVP's shipped heuristic, exactly
  // "the query itself is phrased as a question" (an agent asking "what open
  // questions exist about X" is itself interrogative). A future classifier
  // could split "question-shaped" from "seeking questions specifically"
  // into two distinct signals without changing QueryPlan's consumers, since
  // this field is already named for the ranking rule it feeds, not for the
  // detection mechanism.
  isQuestionShapedSeekingQuestions: boolean;
  // Computed alongside `strategy` but not consumed by any caller yet
  // (plan-workstream-6.md Phase 2, inert). Symbol-like is always "standard".
  route: QueryRoute;
}

// JUDGMENT CALL (mechanism, not rule — see file header): a small,
// non-exhaustive set of regexes over code-like punctuation/casing. None of
// this is normative; only the resulting `isSymbolLike ⇒ raw` consequence is.
const SYMBOL_LIKE_PATTERNS: RegExp[] = [
  /::/, // namespace/scope resolution (Rust/C++/Ruby-style)
  // function-call syntax, e.g. embed(text). The leading `\w+` is atomically
  // captured via a lookahead + backreference (typescript:S8786 fix — JS has
  // no possessive quantifiers, so this is the documented emulation) so an
  // unmatched trailing `(` can't force quadratic shrink-and-retry
  // backtracking across an unanchored search.
  /(?=(\w+))\1\([^()]*\)/,
  /\b[\w-]+\.[\w-]+\b/, // dotted access, e.g. IndexQuery.searchCandidates, config.yaml
  /[\\/][\w.-]+[\\/][\w.-]*/, // path-like segments with a separator on both sides
  /\b[a-z]+[A-Z]\w*\b/, // camelCase identifier
];

// snake_case identifier, e.g. search_candidates, __init__, _private_field.
// Not expressible as one backtracking-safe regex: an atomic `[A-Za-z0-9]+`
// lookahead (as used above) can't include `_` in its own capture without
// swallowing the literal `_` the pattern also needs to require afterward,
// which would wrongly reject a LEADING underscore like `_private_field`
// (code-review finding — the earlier all-regex version of this check
// dropped every leading-underscore identifier a plain `\w+_\w+` used to
// match). Instead, atomically capture each maximal `\w+` token the same
// backtracking-safe way (typescript:S8786), then check the token's shape in
// plain JS: it's snake_case-like iff some `_` inside it has at least one
// character on both sides, i.e. it isn't the token's first or last
// character — equivalently, the token minus its first and last character
// still contains a `_`.
const WORD_TOKEN_PATTERN = /\b(?=(\w+))\1\b/g;

function hasSnakeCaseToken(text: string): boolean {
  for (const match of text.matchAll(WORD_TOKEN_PATTERN)) {
    const token = match[1]!;
    if (token.length > 2 && token.slice(1, -1).includes("_")) {
      return true;
    }
  }
  return false;
}

function isSymbolLikeQuery(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return SYMBOL_LIKE_PATTERNS.some((pattern) => pattern.test(trimmed)) || hasSnakeCaseToken(trimmed);
}

const INTERROGATIVE_LEAD_WORDS = new Set([
  "what",
  "why",
  "how",
  "when",
  "where",
  "who",
  "whom",
  "whose",
  "which",
  "is",
  "are",
  "was",
  "were",
  "do",
  "does",
  "did",
  "can",
  "could",
  "should",
  "would",
  "will",
  "has",
  "have",
  "had",
]);

function isQuestionShapedQuery(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.endsWith("?")) {
    return true;
  }
  const firstWord = trimmed
    .split(/\s+/, 1)[0]
    ?.toLowerCase()
    .replace(/[^a-z']/g, "");
  return firstWord !== undefined && firstWord.length > 0 && INTERROGATIVE_LEAD_WORDS.has(firstWord);
}

// Route thresholds and markers are judgment (plan-workstream-6.md D2), not
// normative; only "routing never chooses HyDE for a symbol-like query" is.
export const LOOKUP_MAX_TOKENS = 4;
export const COMPLEX_MIN_TOKENS = 12;
export const MULTI_HOP_MARKERS: readonly string[] = [
  "and",
  "versus",
  "vs",
  "compared",
  "between",
  "relationship",
  "impact of",
];

function routeQuery(text: string, isSymbolLike: boolean, isQuestionShaped: boolean): QueryRoute {
  if (isSymbolLike) {
    return "standard";
  }
  const tokens = text.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return "standard";
  }
  // Linear scan: normalize each token, then substring-match a fixed marker
  // list against the space-joined result (no regex over caller text).
  const normalized = ` ${tokens.map((t) => t.toLowerCase().replace(/[^a-z']/g, "")).join(" ")} `;
  const hasMarker = MULTI_HOP_MARKERS.some((m) => normalized.includes(` ${m} `));
  let questionMarks = 0;
  for (const ch of text) {
    if (ch === "?") {
      questionMarks++;
    }
  }
  if (tokens.length >= COMPLEX_MIN_TOKENS || hasMarker || questionMarks > 1) {
    return "complex";
  }
  if (!isQuestionShaped && tokens.length <= LOOKUP_MAX_TOKENS) {
    return "lookup";
  }
  return "standard";
}

// Shipped v1 default (spec-search.md decision log #11) — deterministic,
// costs no LLM call. Wired at the composition root (a later stage); unit
// tests here exercise it directly, per rule-testing rule 4 (a type this
// module owns outright is exercised directly, not faked).
export class RuleBasedClassifier implements QueryClassifier {
  classify(queryText: string): QueryClassification {
    const isSymbolLike = isSymbolLikeQuery(queryText);
    const isQuestionShaped = isQuestionShapedQuery(queryText);
    return {
      isSymbolLike,
      isQuestionShaped,
      route: routeQuery(queryText, isSymbolLike, isQuestionShaped),
    };
  }
}

export class QueryPlanner {
  constructor(private readonly classifier: QueryClassifier) {}

  plan(queryText: string): QueryPlan {
    const classification = this.classifier.classify(queryText);
    return {
      strategy: classification.isSymbolLike ? "raw" : "hyde",
      isSymbolLike: classification.isSymbolLike,
      isQuestionShapedSeekingQuestions: classification.isQuestionShaped,
      route: classification.route ?? "standard",
    };
  }
}
