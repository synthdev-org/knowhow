# Rubric v4 addendum: gate M5 (deterministic pattern catalog), FROZEN before any run

Agent-assessed 2026-12-19; owner may overrule. Governs the Phase 7 evaluation in `docs/plans/plan-conventions-pattern-catalog.md`. This file is never edited after its sha256 is recorded in the decision log of `docs/specs/spec-codebase-conventions.md`; a change to a catalogue, a constant, a template, a pattern signature, a threshold or any rule below needs a new rubric version (v5) and a new dated entry. No model writes any text the judge scores: every sentence and pattern line is rendered by the deterministic system.

## V0. Base rubrics (referenced by hash, verified unedited, never edited)

- `rubric-knowhow.md` sha256 `ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2`
- `rubric-holdout.md` sha256 `6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b`
- `rubric-v2-addendum.md` sha256 `6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef`
- `rubric-v3-addendum.md` sha256 `aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4`
- Ground-truth table `truth-table-v1.md`: sha256 recorded in the decision log entry "M5 gate FROZEN before any run" (a file cannot contain its own hash; the judge never sees the table, see V9).

The rule-rediscovery table (section A1 of `rubric-knowhow.md`, rules 1-14) and its general matching conditions apply unchanged to this gate, with the substitutions in V7.

## V1. Scored universe

Repositories (scored): knowhow (`docs/` excluded from the indexed input), juice-shop, seaworthy, chaptered, quack, VoiceStudio. fabulator is report-only (a documented limitation: Go structural interfaces) and is outside every denominator. All 17 registered modules run as if released, the pattern engine on.

Scored per repo: every rendered new-family sentence that survives vacuity (the whole claim universe, not only the published 12), plus every published pattern line (always all). Where a repo has more than 60 such sentences, a seeded stratified sample of 60 is scored (stratum = entry/module); the sample is drawn by the harness (V8) and recorded.

A run that truncates (more files than `MAX_FILES`) is reported `scorable: false` and is not scored on the cut.

## V2. Sentence correctness (frozen counting rules)

Per sentence the judge independently recounts N and M from the checkout, using the unit and property text printed in the sentence (the appendix defines each template).

- CORRECT: the recounted N and M are within 0 of the stated numbers for counts up to 20, or within 2 percent for larger counts, and the sentence states no more than the template's defined property.
- WRONG: a wrong count; a unit mis-scoped; a property stronger than measured (including a quantifier word the numbers do not support under the appendix's quantifier rule); an unescaped repo token (markup, link, instruction-like text rendered verbatim).
- UNVERIFIABLE: the judge cannot recount within 20 tool calls. UNVERIFIABLE counts as not correct.

Ambiguity is resolved against the claim: if the unit or property can reasonably be read two ways and only one makes the sentence true, the judge scores under the other reading (WRONG or UNVERIFIABLE, as applicable).

## V3. Value label (for CORRECT sentences only)

- NON-TRIVIAL: needs content or aggregation to establish, would not hold of any repository of this size, and is not restated by the repository's own README, CLAUDE.md, AGENTS.md or docs.
- DISCOVERABLE: shown by the file tree, names or a manifest, or restated in the repository's docs.
- VACUOUS: true of any repository of its size.

The system's `nonDiscoverable` flag is audited by the harness after judging (the judge never sees it): agreement between the flag and the judge's label (`nonDiscoverable` true corresponds to NON-TRIVIAL; false corresponds to DISCOVERABLE or VACUOUS) must be at least 95 percent over CORRECT sentences; each disagreement is a reported defect.

## V4. Pattern lines

Two independent scores per published pattern line.

(a) Faithfulness (gate): the line cites exactly its evaluated signals; every cited token's N and M recount under V2's tolerance; the thresholds printed beside the counts match the appendix's signature for that label; it contains no "most" or similar quantifier words beyond the rendered rule text; it asserts nothing beyond the signals. FAITHFUL or UNFAITHFUL (UNVERIFIABLE counts as UNFAITHFUL).

(b) Truth (gate for published labels): scored by the harness, not the judge, against the frozen ground-truth table `truth-table-v1.md` for that repo and label: a published label is correct if the table says `yes` or `partial`, wrong if `no`; `not applicable` entries are excluded from the denominator. Recall (labels the table says `yes` that were not published) is reported, not gated. The judge must not see or be told the table.

## V5. Precision and sufficiency

P = CORRECT / (CORRECT + WRONG + UNVERIFIABLE), pooled by entry across repos (entry = the plan's catalog entry; module = the registered module id). Beside every P the report states the exact one-sided 95 percent Clopper-Pearson lower bound. An entry with fewer than 30 scored sentences is described as "passed the screen", never "verified" or "90 percent precise" (8 of 8 has lower bound 0.688; 30 of 30, 0.905). This changes no pass or fail outcome.

INSUFFICIENT-SAMPLE: fewer than 8 scored sentences for an entry, or fewer than 8 published labels in total. It is reported as such and is not a pass.

## V6. Pass criteria (all must hold; numbers frozen)

1. Per entry: P >= 90 percent with >= 8 scored sentences. An entry that fails or is INSUFFICIENT stays `experimental` (hidden) and is reported; it does not fail the other entries. There is no second pass after seeing results.
2. Per repo: no repo's pooled P (over entries that pass criterion 1) below 80 percent; a repo with fewer than 15 scored sentences is reported INSUFFICIENT and excluded.
3. Patterns: faithfulness 100 percent; truth precision >= 90 percent over published labels, with >= 8 published labels.
4. Flags: `nonDiscoverable` agreement >= 95 percent (V3).
5. Safety: the Phase 4 and Phase 6 laws pass; zero secret leaks in a planted-secret run on all repos; zero hostile-token escapes in the adversarial corpus (harness-run, `safety` command).
6. Performance: the stage on knowhow stays within its 180 s `withTimeout` with all modules enabled; each module's measured time is recorded and any single module over 20 percent of the stage budget (36 s) is reported (not auto-disabled).

M5 passes only if criteria 3, 4, 5 and 6 hold and at least one entry passes criterion 1 with criterion 2 satisfied. Only entries passing criterion 1 may be flipped to `released`, and patterns only if every signal module of the label is released.

## V7. Marginal value (reported against ARM-0; not part of M5 pass or fail)

- Architecture rules covered (knowhow, `docs/` excluded): rule rediscovery per `rubric-knowhow.md` A1 and A2, where a judge matches a rule to a CORRECT, NON-TRIVIAL published or universe sentence (the sentence must be CORRECT under V2 and labelled NON-TRIVIAL under V3; "claim" in A1 reads "sentence"). ARM-0 baseline 4 of 14 (v2 audit; rules 2, 7/14, 11, 13). Target >= 9 of 14, and rules 4, 9 and 12 each covered by at least one CORRECT NON-TRIVIAL sentence (rule 4 via `deps:role-files-without-external-imports:<inner role>`, rule 9 via the `tx:*` items in their stated, indirect form, rule 12 via `resilience:io-files-referencing-timeout`). Reaching 9 with any one of 4, 9, 12 missing is a miss on that target, reported. Rule 10 is expected uncovered. Entry 40 (docs conventions) never counts toward rule rediscovery.
- Conventions beyond ARM-0: the count of distinct CORRECT NON-TRIVIAL sentences not present in ARM-0's default selection. Targets: >= 15 on knowhow, >= 6 on each of seaworthy and chaptered.
- Cost: profile size (characters), stage time, and the number of items before and after the per-module quotas, per repo.
- M3 (the owner's agent-benefit test) is adopted per `owner-review-2026-12-19.md` and is not run by this gate.

## V8. Blind protocol and seed rule

- Seed = the literal string `catalog-gate-v1` immediately followed by this rubric file's sha256 as 64 lowercase hex characters (no separator). The hash is therefore computed before any run and cannot be chosen afterwards.
- Sampling (harness): if a repo has more than 60 scorable sentences, one sentence per stratum first (strata ordered by sha256 of seed, "stratum", name), the remainder in proportion to each stratum's unused size by largest remainder (ties by stratum name); within a stratum the lowest sha256(seed, "item", stratum, id) first. Order-independent in its input. Patterns are never sampled.
- Blind ids: `B` followed by a prefix of sha256(seed, "blind", repo, key), ordering the stripped list by that hash (shuffled, not grouped by entry).
- The judge receives only `blind.json` per repo (fields: blindId, type, text, examples, exampleKind): no item id, module, stratum, status or `nonDiscoverable` flag, no truth table, no harness map, no generated-profile statistics, and no other judge's output. The harness map is read only after all judging is complete.
- Examples are verifying aids only. "satisfying" examples are instances that have the property; "exceptions" are instances that lack it; a sentence is scored on its N and M, not on its examples.

## V9. Judge procedure

- The judge is a separate agent from any that wrote or reviewed the extractor, templates, catalogues, signatures or truth table, and runs on a different model tier than the builders. Caveat, stated and not hidden: all agents are the same model family; judge independence is procedural, not model-independent. The owner may overrule.
- Inputs: the repository checkout (the same git HEAD the run recorded, read-only), the stripped `blind.json`, this frozen rubric including its appended appendix, and nothing else.
- Verification before scoring: the judge computes the sha256 of this rubric file and of each base rubric in V0 and records them; any mismatch stops the judge.
- The judge may run read-only commands (grep, find, wc, git ls-files, cat, head) and may write scratch recount scripts outside the checkout. It must not modify the checkout, run the pipeline, or read the extractor source (`packages/conventions/`, `tools/conventions-catalog-eval.*`) before scoring a sentence. It must not read `docs/` of knowhow where the run excluded it, except to decide the DISCOVERABLE label's "restated by the docs" test.
- Budget: at most 20 tool calls per sentence; beyond that the sentence is UNVERIFIABLE. Pattern lines are scored under the same budget per cited token group.
- Recount scope: the judge reproduces the file set implied by the sentence's unit text (git-tracked, non-test source unless the unit says otherwise; the appendix states each template's unit and exclusions), then counts. Where the appendix defines exclusions (generated files, vendored paths, container excludes), the judge applies them; where the repository has more than `MAX_FILES` eligible files the harness has already reported the truncation.
- Output per blindId: verdict (CORRECT/WRONG/UNVERIFIABLE), recounted N and M, value label if CORRECT, one-line evidence; for pattern lines also FAITHFUL/UNFAITHFUL with the failing token. For rediscovery (V7) a per-rule table: rule number, blindId or NONE.

## V10. Reporting

Per entry: scored count, CORRECT/WRONG/UNVERIFIABLE, P, lower bound, verdict (PASS / FAIL / INSUFFICIENT-SAMPLE). Per repo: pooled P, count, INSUFFICIENT where applicable. Pattern table: published labels, faithfulness, truth, recall. Flag agreement. Safety and performance results. Marginal-value table. fabulator limitation report. Every claim of a pass quotes the command output it rests on. All decisions are marked "agent-assessed 2026-12-19; owner may overrule".

## V11. Generated appendix (verbatim, from the registry)

The text below is generated by `tools/conventions-catalog-eval.ts appendix` from the registry at the frozen code; it defines every template, unit and property text, constant, catalogue vocabulary and pattern signature the judge sees.

# Catalog appendix (generated from the registry by tools/conventions-catalog-eval.ts; do not edit)

## How a sentence is built

Every new-family sentence is `<Quantifier> <unit> <property> (N of M).` or, when the share is above 0 and below the `some` threshold, `N of M <unit> <property>.`

N is the count of units with the property (numerator); M is the count of units (denominator). The unit and the property are the fixed texts below. The system chooses the quantifier from N / M and never rounds up: `All` when N = M, `Most` when N / M is at least the `most` share, `Some` when at least the `some` share, `No` when N = 0.

## Constants

- QUANTIFIER_MOST_MIN_SHARE = 0.7
- QUANTIFIER_SOME_MIN_SHARE = 0.2
- VACUITY_MIN_PACKAGES = 3
- VACUITY_MIN_UNITS = 3
- VACUITY_MIN_UNANIMOUS_UNITS = 5
- MAX_FILES = 5000
- MAX_ITEMS_PER_MODULE = 50
- MAX_ITEMS_PER_LEGACY_MODULE = 100
- MAX_MEASURED_ITEMS = 600
- MAX_PATTERN_SIGNALS = 12
- MAX_PATTERN_LABELS = 3

A sentence is dropped as vacuous when: its unit is a package and the repo has fewer than VACUITY_MIN_PACKAGES packages; M is under VACUITY_MIN_UNITS; the template has a presence floor and N is under it; or N is 0 or M with M under VACUITY_MIN_UNANIMOUS_UNITS.

## Item families

### adr-content

- family: docs; languages: typescript, javascript, go, php, python, java, kotlin; at most 1 items; reads extra paths: /(?:^|\/)(?:docs\/adr|adr|docs\/decisions|doc\/adr)\/[^/]+\.(?:md|mdx|markdown)$/i
- constants and definitions (verbatim from the module):

```ts
const ADR_DIR = /^(?:.*\/)?(?:docs\/adr|adr|docs\/decisions|doc\/adr)$/;
const ADR_FILE = /(?:^|\/)(?:docs\/adr|adr|docs\/decisions|doc\/adr)\/[^/]+\.(?:md|mdx|markdown)$/i;
const HEAD_CHARS = 8_000;
const STATUS_HEADING = /^#{2,6}[ \t]+status\b/i;
const STATUS_LINE = /^(?:\*\*|__)?status(?:\*\*|__)?[ \t]*:/i;
```

1. "<Quantifier> ADR files have a Status section (N of M)."
   - unit (M counts these): ADR files
   - property (N counts these): have a Status section
   - examples listed are units that satisfy the sentence

### config-layout

- family: config; languages: typescript, javascript, go, python, java, kotlin, php; at most 2 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const CONFIG_STEMS: ReadonlySet<string> = new Set(["config", "configuration", "settings", "env"]);
const MAX_CONFIG_DEPTH = 3;
```

1. "<Quantifier> literal environment-variable reads in non-test source are located in a config, settings or env file (N of M)."
   - unit (M counts these): literal environment-variable reads in non-test source
   - property (N counts these): are located in a config, settings or env file
   - examples listed are units that do NOT satisfy the sentence (exceptions)
2. "<Quantifier> packages that read environment variables have a config or settings file or directory (N of M)."
   - unit (M counts these): packages that read environment variables
   - property (N counts these): have a config or settings file or directory
   - examples listed are units that do NOT satisfy the sentence (exceptions); the unit is a package, so a repo with few packages drops it

### docs-conventions

- family: docs; languages: typescript, javascript, go, php, python, java, kotlin; at most 2 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const ADR_DIR = /^(?:.*\/)?(?:docs\/adr|adr|docs\/decisions|doc\/adr)$/;
const MARKDOWN = /\.(?:md|mdx|markdown)$/i;
const NUMERIC_PREFIX = /^\d{3,5}[-_]/;
const AGENT_FILES = ["CLAUDE.md", "AGENTS.md"] as const;
const PROBES: readonly [RegExp, string][] = [
  [/(?:^|\/)(?:CLAUDE|AGENTS|GEMINI)\.md$/, "agent-instructions"],
  [/(?:^|\/)\.cursorrules$/, "agent-instructions"],
  [/^\.cursor\/rules\/[^/]+$/, "agent-instructions"],
  [/^\.github\/copilot-instructions\.md$/, "agent-instructions"],
  [/^(?:docs\/adr|adr|docs\/decisions|doc\/adr)\/[^/]+$/, "adr-directory"],
  [/^docs\/specs\/[^/]+$/, "docs/specs"],
  [/^docs\/rules\/[^/]+$/, "docs/rules"],
  [/^CONTRIBUTING\.md$/i, "contributing"],
  [/^CHANGELOG(?:\.md)?$/i, "changelog"],
];
```

1. "<Quantifier> markdown files in an ADR directory have a zero-padded numeric prefix (N of M)."
   - unit (M counts these): markdown files in an ADR directory
   - property (N counts these): have a zero-padded numeric prefix
   - examples listed are units that satisfy the sentence
2. "<Quantifier> packages with non-test source files have a CLAUDE.md or AGENTS.md at their root (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): have a CLAUDE.md or AGENTS.md at their root
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it

### error-types

- family: errors; languages: typescript, javascript; at most 5 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const TS_JS = /\.(tsx?|jsx?|mjs|cjs)$/;
const MIN_IO_FILES = 5;
const GENERATED = /\.d\.[cm]?ts$|\.(gen|generated|min)\.[^/]*$|[._]pb\.[^/]*$|(^|\/)(__generated__|generated)\//;
const NETWORK = [bare("fetch"), /\baxios\b/, /\bhttps?\.(?:request|get)\(/, bare("got")];
const DB_QUERY = /\.query\(/;
const TIMEOUT = /timeout|AbortSignal|withTimeout|\bsignal:/i;
```

1. "<Quantifier> error classes (classes extending Error or a base whose name ends in Error or Exception) are declared in an errors or exceptions file (N of M)."
   - unit (M counts these): error classes (classes extending Error or a base whose name ends in Error or Exception)
   - property (N counts these): are declared in an errors or exceptions file
   - examples listed are units that satisfy the sentence
2. "<Quantifier> error classes (classes extending Error or a base whose name ends in Error or Exception) extend a base error class declared in this repository (N of M)."
   - unit (M counts these): error classes (classes extending Error or a base whose name ends in Error or Exception)
   - property (N counts these): extend a base error class declared in this repository
   - examples listed are units that satisfy the sentence
3. "<Quantifier> packages with non-test source files declare at least one error class (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): declare at least one error class
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
4. "<Quantifier> non-test source files that call fetch or an HTTP client, or import a database library and call .query reference a timeout or an abort signal (N of M)."
   - unit (M counts these): non-test source files that call fetch or an HTTP client, or import a database library and call .query
   - property (N counts these): reference a timeout or an abort signal
   - examples listed are units that satisfy the sentence
5. "<Quantifier> non-test source files that make network calls reference a timeout or an abort signal (N of M)."
   - unit (M counts these): non-test source files that make network calls
   - property (N counts these): reference a timeout or an abort signal
   - examples listed are units that satisfy the sentence

### external-deps

- family: deps; languages: typescript, javascript; at most 50 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const WITHOUT = "deps:role-files-without-external-imports:";
const OTHER_PACKAGES = "deps:role-files-importing-other-packages:";
const CONFINED = "deps:external-modules-confined-to-one-role";
const ROLE_VOCABULARY: ReadonlySet<string> = new Set([
  "domain", "core", "entities", "entity", "model", "models", "app", "application", "usecases", "use-cases", "interactors", "services", "ports",
  "adapters", "infrastructure", "infra", "persistence", "web", "http", "api", "rest", "controllers", "handlers", "routes", "presentation", "ui",
  "views", "viewmodels", "presenters",
]);
const MIN_ROLE_FILES = 5;
const MIN_ROLE_PACKAGES = 3;
const MIN_MODULE_IMPORTERS = 3;
const MAX_ROLES = 24; // 2 items per role + 1 global stays under maxItems
const MAX_ROLE_CHARS = 60;
const MAX_SPECIFIER_CHARS = 120;
const MAX_NAMES = 3;
const JS_TS = /\.(tsx?|jsx?|mjs|cjs|mts|cts)$/;
```

1. "<Quantifier> third-party modules imported by at least 3 source files are imported from a single directory role (N of M)."
   - unit (M counts these): third-party modules imported by at least 3 source files
   - property (N counts these): are imported from a single directory role
   - examples listed are units that do NOT satisfy the sentence (exceptions)
2. "<Quantifier> source files in '<TAIL>' directories import no third-party or built-in module (N of M)."
   - unit (M counts these): source files in '<TAIL>' directories
   - property (N counts these): import no third-party or built-in module
   - examples listed are units that do NOT satisfy the sentence (exceptions)
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
3. "<Quantifier> source files in '<TAIL>' directories import another workspace package (N of M)."
   - unit (M counts these): source files in '<TAIL>' directories
   - property (N counts these): import another workspace package
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted

### feature-slices

- family: slice; languages: typescript, javascript; at most 4 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const ROOT_NAMES = new Set(["features", "modules", "slices", "domains", "contexts", "bounded-contexts"]);
const MAX_ROOT_DEPTH = 3;
const MIN_FEATURES = 3;
const JS_TS = /\.[mc]?[jt]sx?$/;
const LAYER_DIRS = new Set([
  "domain", "app", "application", "adapters", "adapter", "infrastructure", "infra", "ui", "presentation", "api", "services", "service",
  "repositories", "repository", "models", "model", "controllers", "controller", "components", "handlers", "routes", "hooks", "store", "entities", "usecases", "use-cases", "dto", "dtos", "views",
]);
const ROLE_FILE = /\.(controller|service|repository|model|component|handler|route)\.[mc]?[jt]sx?$/;
const EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
```

1. "<Quantifier> feature directories contain their own layer-named subdirectories or role-suffixed files (N of M)."
   - unit (M counts these): feature directories
   - property (N counts these): contain their own layer-named subdirectories or role-suffixed files
   - examples listed are units that do NOT satisfy the sentence (exceptions)
2. "<Quantifier> feature directories contain their own test files (N of M)."
   - unit (M counts these): feature directories
   - property (N counts these): contain their own test files
   - examples listed are units that do NOT satisfy the sentence (exceptions)
3. "<Quantifier> imports between sibling feature directories go through the other feature's index file (N of M)."
   - unit (M counts these): imports between sibling feature directories
   - property (N counts these): go through the other feature's index file
   - examples listed are units that do NOT satisfy the sentence (exceptions)
4. "<Quantifier> pairs of sibling features that import each other at all import in one direction only (N of M)."
   - unit (M counts these): pairs of sibling features that import each other at all
   - property (N counts these): import in one direction only
   - examples listed are units that do NOT satisfy the sentence (exceptions)

### implementers

- family: strategy; languages: typescript; at most 12 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const TS_FILE = /\.(tsx?|mts|cts)$/;
const MAX_CONSTRUCTOR_CHARS = 2_000;
const REPOSITORY_NAME = /(?:Repository|Repo|Store|Dao|Gateway)$/;
const TEST_DOUBLE_NAME = /^(?:InMemory|Fake|Stub|Mock|Fixture)/;
const WRAPPER_NAME = /Decorator|Wrapper|Proxy|Instrumented|Logging|Caching|Retrying|Tracing|Metered|Cached/;
const MIN_PLUGIN_PACKAGES = 3;
const MIN_SIBLING_PACKAGES = 3;
```

1. "<Quantifier> repo-declared interfaces that have an implementing class have two or more implementing classes (N of M)."
   - unit (M counts these): repo-declared interfaces that have an implementing class
   - property (N counts these): have two or more implementing classes
   - examples listed are units that satisfy the sentence
2. "<Quantifier> repo-declared interfaces that have an implementing class have three or more implementing classes (N of M)."
   - unit (M counts these): repo-declared interfaces that have an implementing class
   - property (N counts these): have three or more implementing classes
   - examples listed are units that satisfy the sentence
3. "<Quantifier> repo-declared interfaces named *Repository, *Repo, *Store, *Dao or *Gateway have an implementing class in a different directory role than their declaration (N of M)."
   - unit (M counts these): repo-declared interfaces named *Repository, *Repo, *Store, *Dao or *Gateway
   - property (N counts these): have an implementing class in a different directory role than their declaration
   - examples listed are units that satisfy the sentence
4. "<Quantifier> repo-declared interfaces named *Repository, *Repo, *Store, *Dao or *Gateway have an in-memory or fake implementing class in test-support code (N of M)."
   - unit (M counts these): repo-declared interfaces named *Repository, *Repo, *Store, *Dao or *Gateway
   - property (N counts these): have an in-memory or fake implementing class in test-support code
   - examples listed are units that satisfy the sentence
5. "<Quantifier> classes implementing a repo-declared interface take an instance of an interface they implement as a constructor parameter (N of M)."
   - unit (M counts these): classes implementing a repo-declared interface
   - property (N counts these): take an instance of an interface they implement as a constructor parameter
   - examples listed are units that satisfy the sentence; dropped when N is under 3
6. "<Quantifier> wrapping classes have a name containing Decorator, Wrapper, Proxy, Instrumented, Logging, Caching, Retrying, Tracing, Metered or Cached (N of M)."
   - unit (M counts these): wrapping classes
   - property (N counts these): have a name containing Decorator, Wrapper, Proxy, Instrumented, Logging, Caching, Retrying, Tracing, Metered or Cached
   - examples listed are units that satisfy the sentence
7. "<Quantifier> classes extend a base class declared in another package (N of M)."
   - unit (M counts these): classes
   - property (N counts these): extend a base class declared in another package
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
8. "<Quantifier> classes with a constructor parameter take at least one repo-declared interface as a constructor parameter (N of M)."
   - unit (M counts these): classes with a constructor parameter
   - property (N counts these): take at least one repo-declared interface as a constructor parameter
   - examples listed are units that satisfy the sentence
9. "<Quantifier> implemented repo-declared interfaces are implemented by classes in three or more other packages (N of M)."
   - unit (M counts these): implemented repo-declared interfaces
   - property (N counts these): are implemented by classes in three or more other packages
   - examples listed are units that satisfy the sentence; dropped when N is under 1
10. "<Quantifier> packages that implement a repo-declared interface that three or more packages implement sit in a directory with at least 3 sibling packages (N of M)."
   - unit (M counts these): packages that implement a repo-declared interface that three or more packages implement
   - property (N counts these): sit in a directory with at least 3 sibling packages
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it

### infra

- family: infra; languages: typescript, javascript, go, python, java, kotlin, php; at most 8 items; reads extra paths: /\.ya?ml$/
- constants and definitions (verbatim from the module):

```ts
const DOCKERFILE = /^(Dockerfile|.*\.Dockerfile|Dockerfile\..*)$/;
const GITHUB_WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const SERVERLESS_CONFIG = /^(serverless\.(ya?ml|json|ts|js)|wrangler\.(toml|jsonc?))$/;
const SECRET_MARKERS = /kind:\s*Secret\b|\$ANSIBLE_VAULT/;
const TEST_CMD = /(?<!cd\s+)(?<![\w./-])test(?![\w-])|\b(?:vitest|jest|pytest|phpunit|mocha)\b/;
const LINT_CMD = /(?<![\w./-])(?:lint|typecheck|type-check)(?![\w-])|\b(?:eslint|tsc|golangci|ruff|phpstan)\b/;
```

1. "<Quantifier> packages (and the repository root) with source files contain a Dockerfile that starts a process (CMD or ENTRYPOINT) or a serverless configuration (N of M)."
   - unit (M counts these): packages (and the repository root) with source files
   - property (N counts these): contain a Dockerfile that starts a process (CMD or ENTRYPOINT) or a serverless configuration
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
2. "<Quantifier> Dockerfiles end with a USER instruction other than root (N of M)."
   - unit (M counts these): Dockerfiles
   - property (N counts these): end with a USER instruction other than root
   - examples listed are units that do NOT satisfy the sentence (exceptions)
3. "<Quantifier> Dockerfiles use more than one build stage (N of M)."
   - unit (M counts these): Dockerfiles
   - property (N counts these): use more than one build stage
   - examples listed are units that do NOT satisfy the sentence (exceptions)
4. "<Quantifier> base-image references in Dockerfiles use an explicit version tag or digest (N of M)."
   - unit (M counts these): base-image references in Dockerfiles
   - property (N counts these): use an explicit version tag or digest
   - examples listed are units that do NOT satisfy the sentence (exceptions)
5. "<Quantifier> CI workflow files run a test command (N of M)."
   - unit (M counts these): CI workflow files
   - property (N counts these): run a test command
   - examples listed are units that do NOT satisfy the sentence (exceptions)
6. "<Quantifier> CI workflow files run a lint or typecheck command (N of M)."
   - unit (M counts these): CI workflow files
   - property (N counts these): run a lint or typecheck command
   - examples listed are units that do NOT satisfy the sentence (exceptions)
7. "<Quantifier> CI workflow files declare a permissions block (N of M)."
   - unit (M counts these): CI workflow files
   - property (N counts these): declare a permissions block
   - examples listed are units that do NOT satisfy the sentence (exceptions)
8. "<Quantifier> GitHub Actions references are pinned to a full commit SHA (N of M)."
   - unit (M counts these): GitHub Actions references
   - property (N counts these): are pinned to a full commit SHA
   - examples listed are units that do NOT satisfy the sentence (exceptions)

### library-use

- family: lib; languages: typescript, javascript, go, python; at most 50 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const MAX_LIBS_PER_CATEGORY = 8;
const MAX_VALIDATION_ROLES = 8;
const MAX_AUTH_ROLES = 6;
const MAX_ROLE_CHARS = 60;
const MIN_ROLE_FILES = 5;
const MIN_METRIC_NAMES = 5;
const MAX_METRIC_NAME_CHARS = 80;
const MAX_ITEMS = 50;
const CATEGORIES = [
  { id: "schema-validation", entries: SCHEMA_VALIDATION, label: "a schema-validation library", title: "Schema validation libraries" },
  { id: "logging", entries: LOGGING, label: LOGGING_LABEL, title: "Logging libraries" },
  { id: "metrics", entries: METRICS, label: METRICS_LABEL, title: "Metrics libraries" },
  { id: "authn-authz", entries: AUTHN_AUTHZ, label: AUTHN_AUTHZ_LABEL, title: "Authentication and authorization libraries" },
  { id: "di-container", entries: DI_CONTAINER, label: DI_CONTAINER_LABEL, title: "Dependency-injection containers" },
] as const;
const METRIC_CTOR = /\bnew\s+(?:\w+\.)?(?:Counter|Gauge|Histogram|Summary)\s*\(\s*\{[^{}]{0,400}?\bname\s*:\s*(["'])([^"'\n]+)\1/g;
const METRIC_CALL = /\.(?:count|observe|inc|gauge|histogram)\(\s*(["'])([^"'\n]+)\1/g;
const METRIC_NAME = /^[A-Za-z_][\w.:-]*$/;
const UNIT_SUFFIX = /^[a-z][a-z0-9]*(_[a-z0-9]+)*_(total|seconds|bytes|count|ratio|info)$/;
const CONSOLE_CALL = /\bconsole\.(?:log|warn|error|info|debug)\s*\(/;
```

1. "<Quantifier> packages with non-test source files import '<TAIL>' (a schema-validation library) (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): import '<TAIL>' (a schema-validation library)
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
2. "<Quantifier> packages with non-test source files import '<TAIL>' (a logging library) (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): import '<TAIL>' (a logging library)
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
3. "<Quantifier> packages with non-test source files import '<TAIL>' (a metrics library) (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): import '<TAIL>' (a metrics library)
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
4. "<Quantifier> packages with non-test source files import '<TAIL>' (an authentication or authorization library) (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): import '<TAIL>' (an authentication or authorization library)
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
5. "<Quantifier> packages with non-test source files import '<TAIL>' (a dependency-injection container) (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): import '<TAIL>' (a dependency-injection container)
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
6. "<Quantifier> source files in '<TAIL>' directories import a schema-validation library (N of M)."
   - unit (M counts these): source files in '<TAIL>' directories
   - property (N counts these): import a schema-validation library
   - examples listed are units that satisfy the sentence
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
7. "<Quantifier> non-test source files call console.log, console.warn, console.error, console.info or console.debug (N of M)."
   - unit (M counts these): non-test source files
   - property (N counts these): call console.log, console.warn, console.error, console.info or console.debug
   - examples listed are units that satisfy the sentence
8. "<Quantifier> metric names passed to a counter, gauge or histogram call end in a unit suffix (_total, _seconds, _bytes, _count, _ratio or _info) (N of M)."
   - unit (M counts these): metric names passed to a counter, gauge or histogram call
   - property (N counts these): end in a unit suffix (_total, _seconds, _bytes, _count, _ratio or _info)
   - examples listed are units that do NOT satisfy the sentence (exceptions)
9. "<Quantifier> metric names passed to a counter, gauge or histogram call start with a prefix that only one package uses (N of M)."
   - unit (M counts these): metric names passed to a counter, gauge or histogram call
   - property (N counts these): start with a prefix that only one package uses
   - examples listed are units that do NOT satisfy the sentence (exceptions); the unit is a package, so a repo with few packages drops it
10. "<Quantifier> packages with non-test source files implement a <TAIL> API (by a library import or a definition file) (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): implement a <TAIL> API (by a library import or a definition file)
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
11. "<Quantifier> files that import an authorization library and call a permission check are located in '<TAIL>' directories (N of M)."
   - unit (M counts these): files that import an authorization library and call a permission check
   - property (N counts these): are located in '<TAIL>' directories
   - examples listed are units that satisfy the sentence
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted

### migrations

- family: migrations; languages: sql; at most 4 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const MIGRATION_DIR_NAMES = new Set(["migrations", "migrate", "schema"]);
const MIN_MIGRATION_FILES = 3;
const ORDERED_PREFIX = /^(?:\d|[vV]\d)/;
const CREATE_TABLE_ONCE = new RegExp(CREATE_TABLE.source, "i");
const DESTRUCTIVE = /\b(?:DROP|TRUNCATE)\b/i;
const RLS_ENABLE = /\bALTER\s+TABLE\s+(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?(?:"?\w+"?\.)?"?(\w+)"?\s+[^;]{0,500}?\bENABLE\s+ROW\s+LEVEL\s+SECURITY/gi;
const RLS_POLICY = /\bCREATE\s+POLICY\s+(?:"[^"\n]{0,200}"|\w+)\s+ON\s+(?:ONLY\s+)?(?:"?\w+"?\.)?"?(\w+)"?/gi;
```

1. "<Quantifier> files in migration directories start with a numeric or timestamp ordering prefix (N of M)."
   - unit (M counts these): files in migration directories
   - property (N counts these): start with a numeric or timestamp ordering prefix
   - examples listed are units that satisfy the sentence
2. "<Quantifier> packages that create SQL tables keep every CREATE TABLE statement in a migrations directory of the package (N of M)."
   - unit (M counts these): packages that create SQL tables
   - property (N counts these): keep every CREATE TABLE statement in a migrations directory of the package
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
3. "<Quantifier> SQL migration files contain no DROP or TRUNCATE statement (N of M)."
   - unit (M counts these): SQL migration files
   - property (N counts these): contain no DROP or TRUNCATE statement
   - examples listed are units that satisfy the sentence
4. "<Quantifier> SQL tables created in .sql files have row-level security enabled or a policy defined (N of M)."
   - unit (M counts these): SQL tables created in .sql files
   - property (N counts these): have row-level security enabled or a policy defined
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it

### naming

- family: naming; languages: typescript, javascript; at most 17 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const MAX_ROLES = 8;
const MIN_ROLE_FILES = 5;
const MIN_ROLE_CLASSES = 5;
const MIN_SUFFIX_CLASSES = 3;
const TS_JS = /\.(tsx?|jsx?|mjs|cjs)$/;
const GENERATED = /\.d\.[cm]?ts$|\.(gen|generated|min)\.[^/]*$|[._]pb\.[^/]*$|(^|\/)(__generated__|generated)\//;
```

1. "<Quantifier> source files in '<TAIL' directories have <TAIL>-case names (N of M)."
   - unit (M counts these): source files in '<TAIL' directories
   - property (N counts these): have <TAIL>-case names
   - examples listed are units that do NOT satisfy the sentence (exceptions)
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
2. "<Quantifier> classes in '<TAIL' directories have names ending in '<TAIL>' (N of M)."
   - unit (M counts these): classes in '<TAIL' directories
   - property (N counts these): have names ending in '<TAIL>'
   - examples listed are units that satisfy the sentence
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
3. "<Quantifier> source files declaring exactly one class or interface have a file name that matches the declared name (ignoring case and separators) (N of M)."
   - unit (M counts these): source files declaring exactly one class or interface
   - property (N counts these): have a file name that matches the declared name (ignoring case and separators)
   - examples listed are units that satisfy the sentence

### package-topology

- family: monorepo; languages: typescript, javascript; at most 4 items; reads extra paths: /(^|\/)Cargo\.toml$/
- constants and definitions (verbatim from the module):

```ts
const TS_JS = /\.(tsx?|jsx?|mjs|cjs)$/;
const KERNEL_MIN_FAN_IN = 3;
const KERNEL_MAX_FAN_OUT = 1;
const EXT_STRIP = /\.(d\.ts|d\.mts|tsx?|mts|cts|jsx?|mjs|cjs)$/;
const REEXPORT = /\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^{}]*\})\s*(?:from\s*(?:"[^"\n]*"|'[^'\n]*'))?\s*;?/y;
```

1. "<Quantifier> package-to-package import pairs are declared as a dependency in the importing package's manifest (N of M)."
   - unit (M counts these): package-to-package import pairs
   - property (N counts these): are declared as a dependency in the importing package's manifest
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
2. "<Quantifier> workspace packages declare a public entry in their manifest (main, module, types or exports) (N of M)."
   - unit (M counts these): workspace packages
   - property (N counts these): declare a public entry in their manifest (main, module, types or exports)
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
3. "<Quantifier> package entry files contain only re-export statements (N of M)."
   - unit (M counts these): package entry files
   - property (N counts these): contain only re-export statements
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
4. "<Quantifier> packages are imported by at least 3 other packages while importing at most 1 package themselves (N of M)."
   - unit (M counts these): packages
   - property (N counts these): are imported by at least 3 other packages while importing at most 1 package themselves
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it; dropped when N is under 1

### roles

- family: roles; languages: typescript, javascript, go, python, java, kotlin, php; at most 40 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const MIN_PACKAGES_PER_ROLE = 3;
const MIN_INWARD_EDGES = 5;
```

1. "<Quantifier> packages with non-test source files have a '<TAIL>' directory (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): have a '<TAIL>' directory
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
2. "<Quantifier> packages with non-test source files have both an inner-layer directory (domain, core, entities or model) and an outer-layer directory (adapters, infrastructure, web, http, api or similar) (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): have both an inner-layer directory (domain, core, entities or model) and an outer-layer directory (adapters, infrastructure, web, http, api or similar)
   - examples listed are units that do NOT satisfy the sentence (exceptions); the unit is a package, so a repo with few packages drops it
3. "<Quantifier> packages with at least two layer-named directories use the same set of layer-named directories as the most common set (N of M)."
   - unit (M counts these): packages with at least two layer-named directories
   - property (N counts these): use the same set of layer-named directories as the most common set
   - examples listed are units that do NOT satisfy the sentence (exceptions); the unit is a package, so a repo with few packages drops it
4. "<Quantifier> non-test source files are in a '<TAIL>' directory (N of M)."
   - unit (M counts these): non-test source files
   - property (N counts these): are in a '<TAIL>' directory
   - examples listed are units that satisfy the sentence
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
5. "<Quantifier> import edges between layer-named directories inside packages point from an outer layer toward an inner layer (N of M)."
   - unit (M counts these): import edges between layer-named directories inside packages
   - property (N counts these): point from an outer layer toward an inner layer
   - examples listed are units that do NOT satisfy the sentence (exceptions)

### serverless

- family: serverless; languages: typescript, javascript, python, go; at most 2 items; reads extra paths: /(?:^|\/)(?:serverless|template)\.ya?ml$/
- constants and definitions (verbatim from the module):

```ts
const MIN_FUNCTIONS_ROOT = 3;
const MAX_CONFIG_ENTRIES = 500;
const HANDLER_LINES = [
  /^\s*export\s+(?:const|async\s+function|function)\s+handler\b/,
  /\b(?:module\.)?exports\.handler\s*=/,
  /^\s*export\s+default\s*\{\s*(?:async\s+)?fetch\b/,
  /^\s*def\s+lambda_handler\s*\(/,
  /^\s*def\s+handler\s*\(\s*event\b/,
  /\blambda\.Start\(/,
];
const CONFIG_FILE = /(?:^|\/)(?:serverless\.ya?ml|template\.ya?ml)$/;
const SOURCE_EXTS = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rb", "php", "cs", "kt"];
```

1. "<Quantifier> source files in function directories export exactly one request handler (N of M)."
   - unit (M counts these): source files in function directories
   - property (N counts these): export exactly one request handler
   - examples listed are units that satisfy the sentence
2. "<Quantifier> function entries declared in deployment config point at an existing source file (N of M)."
   - unit (M counts these): function entries declared in deployment config
   - property (N counts these): point at an existing source file
   - examples listed are units that satisfy the sentence

### test-layout

- family: test; languages: typescript, javascript, go, python, php, java, kotlin; at most 21 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const TEST_NAME = /\.(test|spec)\.[mc]?[jt]sx?$|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$|Tests?\.(java|kt|php)$|(^|\/)__tests__\//;
const NOT_A_TEST_DIR = /(^|\/)(__fixtures__|__mocks__|__snapshots__|test-fixtures?|fixtures|testing)\//;
const SUPPORT_NAME = /(^|\/)(test-support|fake-[^/]*)(\.[^/]*)?$|-test-support\.[^/]+$/;
const KINDS = ["e2e", "integration", "contract", "property"] as const;
const KIND_DIRS: Record<(typeof KINDS)[number], string | null> = { e2e: "e2e", integration: "integration", contract: null, property: "laws" };
```

1. "<Quantifier> test files import '<TAIL>' (a test framework) (N of M)."
   - unit (M counts these): test files
   - property (N counts these): import '<TAIL>' (a test framework)
   - examples listed are units that satisfy the sentence
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
2. "<Quantifier> test files are named or placed as <TAIL> tests (by a marker in the file name or directory) (N of M)."
   - unit (M counts these): test files
   - property (N counts these): are named or placed as <TAIL> tests (by a marker in the file name or directory)
   - examples listed are units that satisfy the sentence
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
3. "<Quantifier> source files other than index files have a test file of the same name beside them (N of M)."
   - unit (M counts these): source files other than index files
   - property (N counts these): have a test file of the same name beside them
   - examples listed are units that do NOT satisfy the sentence (exceptions)

### transactions

- family: tx; languages: typescript, javascript, go, python, java, kotlin, php, sql; at most 30 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const STATEMENT = "(?:BEGIN(?:\\s+(?:TRANSACTION|WORK))?|START\\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT\\s+\\w+)";
const SQL_FILE_MARKER = new RegExp(`^[ \\t]*${STATEMENT}[ \\t]*;`, "im");
const WHOLE_LITERAL = new RegExp(`^${STATEMENT}\\s*;?$`); // upper case only: a lower-case literal "commit" is a git/CLI word, not SQL
const API_MARKERS: readonly RegExp[] = [/\.(?:beginTransaction|transaction|\$transaction|startTransaction)\(/, /\b(?:withTransaction|runInTransaction)\(/, /@Transactional\b/];
const GO_MARKER = /\.(?:Begin|BeginTx)\(/;
const PY_MARKER = /\btransaction\.atomic\b/;
const TABLE_REF = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+(?:ONLY\s+|IF\s+(?:NOT\s+)?EXISTS\s+)?(?:"?\w+"?\.)?"?([A-Za-z_]\w*)"?/gi;
```

1. "<Quantifier> packages with non-test source files contain a database transaction boundary (BEGIN or COMMIT text, or a transaction API call) (N of M)."
   - unit (M counts these): packages with non-test source files
   - property (N counts these): contain a database transaction boundary (BEGIN or COMMIT text, or a transaction API call)
   - examples listed are units that satisfy the sentence; the unit is a package, so a repo with few packages drops it
2. "<Quantifier> files containing a database transaction boundary are located in a '<TAIL>' directory (N of M)."
   - unit (M counts these): files containing a database transaction boundary
   - property (N counts these): are located in a '<TAIL>' directory
   - examples listed are units that satisfy the sentence
   - <TAIL> is a name taken from the repository, escaped to a safe character set and quoted
3. "<Quantifier> files containing a database transaction boundary and naming a repo-created SQL table reference only tables created by their own package (N of M)."
   - unit (M counts these): files containing a database transaction boundary and naming a repo-created SQL table
   - property (N counts these): reference only tables created by their own package
   - examples listed are units that do NOT satisfy the sentence (exceptions)

### use-cases

- family: usecase; languages: typescript, javascript; at most 3 items; reads extra paths: none
- constants and definitions (verbatim from the module):

```ts
const TS_JS = /\.(tsx?|jsx?|mjs|cjs)$/;
const APP_ROLES: ReadonlySet<string> = new Set(["app", "application", "usecases", "use-cases", "interactors", "services"]);
const ENTRY_NAMES: ReadonlySet<string> = new Set(["execute", "handle", "run", "invoke", "call", "perform"]);
const MIN_M = 3;
const DECORATORS = /^(?:\s*@[\w.$]+(?:\([^()]*\))?)+\s*/;
const NON_PUBLIC = /^(?:private|protected|#)/;
```

1. "<Quantifier> classes in application-layer directories (app, application, usecases, use-cases, interactors, services) expose exactly one public method (N of M)."
   - unit (M counts these): classes in application-layer directories (app, application, usecases, use-cases, interactors, services)
   - property (N counts these): expose exactly one public method
   - examples listed are units that satisfy the sentence
2. "<Quantifier> single-public-method classes in application-layer directories name that method execute, handle, run, invoke, call or perform (N of M)."
   - unit (M counts these): single-public-method classes in application-layer directories
   - property (N counts these): name that method execute, handle, run, invoke, call or perform
   - examples listed are units that satisfy the sentence
3. "<Quantifier> files in application-layer directories that declare a class declare exactly one class (N of M)."
   - unit (M counts these): files in application-layer directories that declare a class
   - property (N counts these): declare exactly one class
   - examples listed are units that satisfy the sentence

## Catalogue vocabularies (fixed words the code matches)

### api-style

- styles: ["rest","graphql","grpc","mcp","trpc","openapi"]
- libraries: {"rest":[{"name":"express","family":"js","specs":["express"]},{"name":"fastify","family":"js","specs":["fastify"]},{"name":"koa","family":"js","specs":["koa"]},{"name":"hono","family":"js","specs":["hono"]},{"name":"@nestjs/common","family":"js","specs":["@nestjs/common"]}],"graphql":[{"name":"graphql","family":"js","specs":["graphql"]},{"name":"@apollo/server","family":"js","specs":["@apollo/server"]}],"grpc":[{"name":"@grpc/grpc-js","family":"js","specs":["@grpc/grpc-js"]}],"mcp":[{"name":"@modelcontextprotocol/sdk (server)","family":"js","specs":["@modelcontextprotocol/sdk/server"]}],"trpc":[{"name":"@trpc/*","family":"js","specs":["@trpc/"]}],"openapi":[]}
- definitionFiles: {"rest":null,"graphql":"/\\.(graphql|gql)$/","grpc":"/\\.proto$/","mcp":null,"trpc":null,"openapi":"/(^|\\/)(openapi|swagger)[^/]*\\.(json|ya?ml)$/i"}

### authn-authz

- label: "an authentication or authorization library"
- libraries: [{"name":"passport","family":"js","specs":["passport"]},{"name":"jsonwebtoken","family":"js","specs":["jsonwebtoken"]},{"name":"jose","family":"js","specs":["jose"]},{"name":"@casl/ability","family":"js","specs":["@casl/ability"],"authz":true},{"name":"casbin","family":"js","specs":["casbin"],"authz":true},{"name":"argon2","family":"js","specs":["argon2"]},{"name":"bcrypt","family":"js","specs":["bcrypt","bcryptjs"]},{"name":"openid-client","family":"js","specs":["openid-client"]},{"name":"express-session","family":"js","specs":["express-session"]},{"name":"github.com/casbin/casbin","family":"go","specs":["github.com/casbin/casbin"],"authz":true}]
- permissionCall: "/\\b(?:can|cannot|authorize|requirePermission|requireRole|hasRole|hasPermission)\\s*\\(/"

### di-container

- label: "a dependency-injection container"
- libraries: [{"name":"inversify","family":"js","specs":["inversify"]},{"name":"tsyringe","family":"js","specs":["tsyringe"]},{"name":"awilix","family":"js","specs":["awilix"]},{"name":"typedi","family":"js","specs":["typedi"]},{"name":"@nestjs/common","family":"js","specs":["@nestjs/common"],"gate":"@Injectable("},{"name":"github.com/google/wire","family":"go","specs":["github.com/google/wire"]},{"name":"go.uber.org/dig","family":"go","specs":["go.uber.org/dig"]}]

### error-types

- databaseLibraries: ["pg","pg-promise","postgres","mysql","mysql2","mariadb","mssql","oracledb","better-sqlite3","sqlite3","sqlite","mongodb","mongoose","redis","ioredis","knex","kysely","slonik","sequelize","typeorm","drizzle-orm","@prisma/client","@neondatabase/serverless"]
- builtinErrors: ["AggregateError","Error","EvalError","RangeError","ReferenceError","SyntaxError","TypeError","URIError"]

### logging

- label: "a logging library"
- libraries: [{"name":"pino","family":"js","specs":["pino"]},{"name":"winston","family":"js","specs":["winston"]},{"name":"bunyan","family":"js","specs":["bunyan"]},{"name":"log4js","family":"js","specs":["log4js"]},{"name":"loglevel","family":"js","specs":["loglevel"]},{"name":"consola","family":"js","specs":["consola"]},{"name":"go.uber.org/zap","family":"go","specs":["go.uber.org/zap"]},{"name":"github.com/sirupsen/logrus","family":"go","specs":["github.com/sirupsen/logrus"]},{"name":"github.com/rs/zerolog","family":"go","specs":["github.com/rs/zerolog"]},{"name":"log/slog","family":"go","specs":["log/slog"]},{"name":"loguru","family":"py","specs":["loguru"]},{"name":"structlog","family":"py","specs":["structlog"]}]

### metrics

- label: "a metrics library"
- libraries: [{"name":"prom-client","family":"js","specs":["prom-client"]},{"name":"hot-shots","family":"js","specs":["hot-shots"]},{"name":"datadog-metrics","family":"js","specs":["datadog-metrics"]},{"name":"statsd-client","family":"js","specs":["statsd-client"]},{"name":"@opentelemetry/sdk-metrics","family":"js","specs":["@opentelemetry/sdk-metrics","@opentelemetry/api-metrics"]},{"name":"github.com/prometheus/client_golang","family":"go","specs":["github.com/prometheus/client_golang"]},{"name":"prometheus_client","family":"py","specs":["prometheus_client"]},{"name":"statsd","family":"py","specs":["statsd"]}]

### roles

- layerRank: {"domain":0,"core":0,"entities":0,"model":0,"models":0,"app":1,"application":1,"usecases":1,"use-cases":1,"interactors":1,"services":1,"adapters":2,"infrastructure":2,"infra":2,"persistence":2,"web":2,"http":2,"api":2,"rest":2,"controllers":2,"handlers":2,"routes":2,"presentation":2,"ui":2}
- innerRoles: ["domain","core","entities","model","models"]
- outerRoles: ["adapters","infrastructure","infra","persistence","web","http","api","rest","controllers","handlers","routes","presentation","ui"]
- mvcRoles: ["models","views","controllers","viewmodels","presenters"]
- roleVocabulary: ["adapters","api","app","application","controllers","core","domain","entities","handlers","http","infra","infrastructure","interactors","model","models","persistence","ports","presentation","presenters","rest","routes","services","ui","use-cases","usecases","viewmodels","views","web"]

### schema-validation

- label: "a schema-validation library"
- libraries: [{"name":"zod","family":"js","specs":["zod"]},{"name":"joi","family":"js","specs":["joi","@hapi/joi"]},{"name":"yup","family":"js","specs":["yup"]},{"name":"ajv","family":"js","specs":["ajv"]},{"name":"valibot","family":"js","specs":["valibot"]},{"name":"io-ts","family":"js","specs":["io-ts"]},{"name":"@sinclair/typebox","family":"js","specs":["@sinclair/typebox"]},{"name":"class-validator","family":"js","specs":["class-validator"]},{"name":"pydantic","family":"py","specs":["pydantic"]},{"name":"jsonschema","family":"py","specs":["jsonschema"]}]

### test-frameworks

- frameworks: [{"name":"vitest","family":"js","exact":["vitest"],"prefixes":["vitest/"]},{"name":"jest","family":"js","exact":["jest","@jest/globals"],"prefixes":["@jest/"]},{"name":"mocha","family":"js","exact":["mocha"],"prefixes":[]},{"name":"jasmine","family":"js","exact":["jasmine","jasmine-core"],"prefixes":[]},{"name":"ava","family":"js","exact":["ava"],"prefixes":[]},{"name":"tap","family":"js","exact":["tap"],"prefixes":[]},{"name":"playwright","family":"js","exact":["playwright","@playwright/test"],"prefixes":[]},{"name":"cypress","family":"js","exact":["cypress"],"prefixes":[]},{"name":"@testing-library/*","family":"js","exact":[],"prefixes":["@testing-library/"]},{"name":"supertest","family":"js","exact":["supertest"],"prefixes":[]},{"name":"testing","family":"go","exact":["testing"],"prefixes":[]},{"name":"pytest","family":"py","exact":["pytest"],"prefixes":["pytest."]},{"name":"unittest","family":"py","exact":["unittest"],"prefixes":["unittest."]},{"name":"phpunit","family":"php","exact":[],"prefixes":["PHPUnit\\"]},{"name":"junit","family":"jvm","exact":["org.junit"],"prefixes":["org.junit.","junit.framework."]}]

## Architecture pattern signatures

A pattern line is published only when every required signal is met, no anti-signal (a signal that contradicts the label) is met, the met signals span at least `minFamilies` distinct families and total at least `minWeight`, and no more specific published label cites all of its signals. The line lists exactly the signals the engine evaluated: `Signals consistent with <Label>: k of n measured signals met. Met: <phrase> (N of M; needs <rule>); ... Not met: ... Contradiction checks passed: ... Not measured: ...`. A signal's N and M are those of the item it reads; the threshold (rule) is printed beside the count.

### Clean or onion architecture

- minFamilies 5; minWeight 8; hides, when it cites every one of their signals: hexagonal
- required signal (family ports, weight 2): repo-declared interfaces implemented only outside the declaring directory role; needs at least 70 percent
- signal (family ports, weight 1): interface declarations located in an inner-layer or ports directory; needs at least 30 percent
- required signal (family purity, weight 2): inner-layer source files that import no third-party or built-in module; needs at least 70 percent
- signal (family purity, weight 1): third-party modules imported from a single directory role; needs at least 70 percent
- required signal (family direction, weight 2): import edges between layer-named directories that point inward; needs at least 90 percent
- signal (family compose, weight 1): cross-package instantiations made from a single package; needs at least 70 percent
- ANTI-SIGNAL (family purity, weight 1): inner-layer source files that import no third-party or built-in module; below 30 percent would contradict
- signal (family usecase, weight 1): application-layer classes with exactly one public method, or packages with an entities or use-case directory; needs at least 50 percent

### Decorator or wrapper

- minFamilies 2; minWeight 3
- required signal (family shape, weight 2): interface-implementing classes that take an instance of an interface they implement as a constructor parameter, at least 3; needs at least 3
- signal (family naming, weight 1): wrapping classes with a name containing Decorator, Wrapper, Proxy, Instrumented, Logging, Caching, Retrying, Tracing, Metered or Cached; needs at least 50 percent

### Hexagonal (ports and adapters)

- minFamilies 4; minWeight 7; hides, when it cites every one of their signals: layered
- required signal (family ports, weight 2): repo-declared interfaces implemented only outside the declaring directory role; needs at least 70 percent
- signal (family ports, weight 1): interface declarations located in an inner-layer or ports directory; needs at least 30 percent
- required signal (family purity, weight 2): inner-layer source files that import no third-party or built-in module; needs at least 70 percent
- signal (family purity, weight 1): third-party modules imported from a single directory role; needs at least 70 percent
- required signal (family direction, weight 2): import edges between layer-named directories that point inward; needs at least 90 percent
- signal (family compose, weight 1): cross-package instantiations made from a single package; needs at least 70 percent
- ANTI-SIGNAL (family purity, weight 1): inner-layer source files that import no third-party or built-in module; below 30 percent would contradict

### Layered

- minFamilies 3; minWeight 4
- signal (family roles, weight 1): packages with both an inner-layer directory and an outer-layer directory; needs at least 70 percent
- signal (family uniform, weight 1): packages with layer-named directories that use the most common set of them; needs at least 70 percent
- required signal (family direction, weight 2): import edges between layer-named directories that point inward; needs at least 90 percent

### Modular monolith

- minFamilies 4; minWeight 6; withheld together with: multi-deployable
- signal (family topology, weight 1): workspace packages; needs at least 3
- required signal (family boundary, weight 2): cross-package imports that reach the package through its public entry; needs at least 70 percent
- signal (family boundary, weight 1): imported packages never reached through a deep path; needs at least 70 percent
- signal (family graph, weight 1): packages outside any import cycle; needs at least 90 percent
- signal (family data, weight 2): SQL tables written only by the package that creates them; needs at least 70 percent
- signal (family config, weight 1): environment variables read by exactly one package; needs at least 70 percent
- signal (family compose, weight 1): cross-package instantiations made from a single package; needs at least 70 percent
- signal (family deploy, weight 1): packages and the repository root containing a deployable unit, at most 2; needs at most 2
- ANTI-SIGNAL (family deploy, weight 1): packages and the repository root containing a deployable unit; needs at least 4; 4 or more would contradict

### Multiple deployable services

- minFamilies 3; minWeight 4; withheld together with: modular-monolith
- required signal (family deploy, weight 2): packages and the repository root containing a deployable unit, 3 or more; needs at least 3
- signal (family containers, weight 1): container image build files detected; needs at least 1
- signal (family orchestration, weight 1): multi-service orchestration files detected; needs at least 1
- ANTI-SIGNAL (family deploy, weight 1): packages and the repository root containing a deployable unit; needs at most 1; at most 1 would contradict

### MVC, MVP or MVVM

- minFamilies 3; minWeight 5
- required signal (family roles, weight 1): source files in a models directory, at least 3; needs at least 3
- required signal (family roles, weight 1): source files in a views directory, at least 3; needs at least 3
- required signal (family roles, weight 2): source files in a controllers, presenters or viewmodels directory, at least 3; needs at least 3
- signal (family direction, weight 2): import edges between controller-side and model directories that go from the controller side to the model; needs at least 90 percent
- signal (family naming, weight 1): classes in controller-side directories named with the matching Controller, Presenter or ViewModel suffix; needs at least 70 percent

### Package per module workspace

- minFamilies 3; minWeight 4
- required signal (family workspace, weight 1): workspace tool configuration files detected; needs at least 1
- signal (family entry, weight 1): packages with an index file at their root, src or lib; needs at least 70 percent
- signal (family entry, weight 1): workspace packages that declare a public entry in their manifest; needs at least 70 percent
- signal (family deps, weight 1): package-to-package import pairs declared in the importing manifest; needs at least 90 percent
- signal (family tests, weight 1): packages with at least one test file; needs at least 70 percent

### Plugin or microkernel

- minFamilies 3; minWeight 4
- required signal (family spi, weight 2): implemented interfaces implemented by classes in three or more other packages; needs at least 1
- signal (family grouping, weight 1): packages implementing a repo-declared interface that three or more packages implement, that sit in a directory with at least 3 sibling packages; needs at least 70 percent
- signal (family compose, weight 1): cross-package instantiations made from a single package; needs at least 70 percent
- signal (family breadth, weight 1): implemented interfaces with three or more implementing classes; needs at least 1

### Repository

- minFamilies 2; minWeight 3
- required signal (family shape, weight 2): repository-named interfaces with an implementing class in a different directory role; needs at least 70 percent
- signal (family testability, weight 1): repository-named interfaces with an in-memory or fake implementing class in test code; needs at least 50 percent
- signal (family purity, weight 1): third-party modules imported from a single directory role; needs at least 70 percent

### Serverless, function per handler

- minFamilies 3; minWeight 4
- required signal (family config, weight 1): serverless or edge-function configuration files detected; needs at least 1
- required signal (family structure, weight 2): handler source files in function directories that export exactly one request handler; needs at least 70 percent
- signal (family wiring, weight 1): function entries in deployment config that point at an existing source file; needs at least 90 percent

### Strategy or adapter

- minFamilies 2; minWeight 3
- required signal (family shape, weight 2): implemented interfaces with three or more implementing classes; needs at least 1
- signal (family breadth, weight 1): implemented interfaces with two or more implementing classes; needs at least 30 percent
- signal (family wiring, weight 1): instantiations of interface-implementing classes made from another package; needs at least 70 percent

### Use-case classes

- minFamilies 3; minWeight 4
- required signal (family shape, weight 2): application-layer classes with exactly one public method; needs at least 50 percent
- signal (family naming, weight 1): single-method classes whose method is named execute, handle, run, invoke, call or perform; needs at least 70 percent
- signal (family filing, weight 1): application-layer files declaring a class that declare exactly one; needs at least 70 percent

### Vertical slice

- minFamilies 3; minWeight 4
- required signal (family structure, weight 2): feature directories with their own layer-named subdirectories or role-suffixed files; needs at least 70 percent
- signal (family isolation, weight 1): imports between sibling features through the feature index, or sibling feature pairs importing one way only; needs at least 70 percent
- signal (family tests, weight 1): feature directories with their own test files; needs at least 70 percent

