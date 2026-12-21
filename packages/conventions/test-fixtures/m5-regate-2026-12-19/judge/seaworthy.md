# Blind judgment: seaworthy (M5 re-gate v2, rubric v5)

Agent-assessed 2026-12-19; owner may overrule. Judge: blind, read-only.
Rubric hashes verified (sha256sum): v5 32ade42118839f750a77196b6dcbbbc675333cda9860716c6976871d6264ee13 OK; rubric-knowhow ceecf3d4...6e4f2 OK; rubric-holdout 6e954f4a...8b OK; v2 6cc84415...87ef OK; v3 aeb88ac4...a4 OK; v4 e8cf67d3...850 OK.
Input: blind-seaworthy.json only (55 items: 54 sentences, 1 pattern). Runner marked seaworthy scorable:true, truncated:false (run-log). Checkout /home/andy/projects/seaworthy at HEAD d44dee2 (run recorded dirty:true; only untracked .codacy/.zcode present).
Recount base: git-tracked files minus fixtures/, node_modules, dist, build, .next, coverage, graphify-out; source = .ts/.tsx/.js/.jsx/.mjs/.cjs/.mts/.cts minus generated (appendix GENERATED); test = appendix TEST_NAME. Result: 303 test files, 517 non-test source files, 6 workspace packages (apps/site, packages/{core,cli,auto-publish,vscode}, server). Scripts in /tmp/claude-1000/s/436470015581/scratchpad/p7b/judge2/rc/.
"in 'X' directories" read as any file under a directory named X (nested included); where a second reasonable reading exists and only one makes the claim true, scored against the claim (V2).

## Judgments

blindId | verdict | value | recount (N of M) | justification
--- | --- | --- | --- | ---
B02186d49 | WRONG | - | 18 of 101 (package reading); 8 of 25 (file reading) | Unit is files in packages that import another workspace package: cli, vscode and server all import one (101 non-test files); claim's 24 = only packages/cli's files. Neither reading gives 7 of 24.
B050bfebc | WRONG | - | 137 of 137 | 'checks' directories also include apps/site/src/app/checks and app/[locale]/checks (4 files); 137 vs 133 exceeds 2 percent.
B0520b0e8 | CORRECT | VACUOUS | 0 of 11 | No reporting file imports zod/joi/etc.; absence of a validation library in a reporter directory is expected of any repo.
B067fb5c2 | WRONG | - | 2 of 15 (top-level dir under package src as "role"); 0 of 15 (parent directory as role) | 15 third-party modules with >=3 non-test importers reproduces; N=2 only if package-root config files ('.') count as a "directory role" (vitest, tsup). Under the parent-directory or layer-vocabulary reading N=0; ambiguity resolved against the claim.
B071b369d | CORRECT | DISCOVERABLE | 6 of 6 | Anthropic/Budgeted/CircuitBreaker/RateLimited/MockLLM/OpenAI *Provider; names restated in docs/rules/api_security.md.
B074b7423 | CORRECT | DISCOVERABLE | 217 of 499 | Non-index non-test source files with a sibling <stem>.test/spec file; visible from the file tree.
B08a4b3e0 | WRONG | - | 13 of 303 | e2e marker in name or directory also hits packages/core/src/license/e2e.test.ts, 5 files under packages/vscode/src/test-e2e/, server/tests/paddle-webhook-e2e.test.ts. 13 vs 6.
B11e20fd2 | CORRECT | NON-TRIVIAL | 0 of 30 | 30 classes; only extends are AstCache/DepCache -> FileCache (same package) and 5 Error subclasses.
B1f64e56a | WRONG | - | 23 of 303 | N matches; M: 303 test files (the repo's own e2e sentence states 303); 294 is off by 9 (>2 percent).
B2f5a94f2 | CORRECT | NON-TRIVIAL | 2 of 6 | Error classes only in packages/core (4) and server (1).
B32cac934 | CORRECT | NON-TRIVIAL | 14 of 88 | Files with exactly one class or interface declaration; 14 name matches; 88 vs 89 within 2 percent.
B33b39ec5 | CORRECT | NON-TRIVIAL | 0 of 5 | All 5 error classes extend built-in Error directly.
B34f01000 | WRONG | - | 287 of 303 | Files with no e2e/integration/contract/property marker: 303 minus 13 e2e, sarif-integration.test.ts, server/tests/integration.test.ts, environment-contract.test.ts = 287; 297 off by 10. ("unit tests by default" also asserts more than measured.)
B38b477ab | CORRECT | DISCOVERABLE | 47 of 47 | All prompts/ files kebab-case; file names.
B3e640f02 | WRONG | - | 24 of 24 (files directly in a package root) | "package-root directories" read as the package root: 24 files (config files etc.); 57 only if files directly in <pkg>/src are also counted. Ambiguity resolved against the claim.
B43525890 | CORRECT | DISCOVERABLE | 3 of 6 | zod imported in apps/site, packages/core, server; in manifests.
B4acc9a4e | CORRECT | NON-TRIVIAL | 2 of 8 | cli and vscode auth credential providers import @seaworthy/core.
B4c97b4b2 | WRONG | - | 5 of 5 | 5 packages read env vars; apps/site (the stated exception) has next.config.ts, sentry.client.config.ts, playwright.config.ts, vitest.config.ts, which are config files under the plain reading.
B537ec035 | CORRECT | VACUOUS | 0 of 10 | No benchmark file imports a validation library; expected anywhere.
B59135060 | CORRECT | DISCOVERABLE | 11 of 11 | reporting/ files kebab-case.
B6229207f | CORRECT | VACUOUS | 32 of 32 | 32 metric names (appendix regexes); only apps/site and server emit metrics, prefixes disjoint, heterogeneous (http, rate, node, license, ...): no per-package namespacing convention; near-trivially true.
B6596adf9 | CORRECT | DISCOVERABLE | 56 of 56 | components/ files PascalCase.
B6831c5be | CORRECT | VACUOUS | 0 of 56 | No React component imports a validation library; expected.
B68e37e49 | CORRECT | NON-TRIVIAL | 7 of 8 | Only vscode secret-credential-provider.ts imports a third-party module (vscode).
B6d841bf1 | WRONG | - | 49 of 488 (package reading); about 7 of 12 (file reading) | "files in packages that call fetch ... or .query": packages apps/site, cli, core, vscode, server call fetch, so the unit is their 488 non-test files. Claim only holds under a file-level reading; ambiguity against the claim.
B8488df56 | WRONG | - | ? of 19 | 'scripts' directories hold 19 non-test source files (root scripts/ has 11); claim counts 8 (packages only), the unit text has no package restriction.
B900d6a6a | CORRECT | NON-TRIVIAL | 6 of 20 | 20 classes with constructor params; interface-typed param: AutoPublishLLMClient, LicenseClient, Budgeted, CircuitBreaker, RateLimited, MockLLMProvider (LoadError[] array params not counted as the interface type).
B90d4cd30 | CORRECT | DISCOVERABLE | 3 of 8 | 8 implementers; Budgeted/CircuitBreaker/RateLimited take inner: LLMProvider. Restated in docs/rules/api_security.md and architecture.md.
B9250643e | CORRECT | DISCOVERABLE | 2 of 6 | prom-client in apps/site and server; manifests.
B9366cb0b | CORRECT | DISCOVERABLE | 3 of 6 | jose in core, cli, server; manifests.
B947b02d3 | CORRECT | NON-TRIVIAL | 0 of 20 | 20 uses: in .github/workflows/ci.yml, all @v4 tags.
B9bd82d64 | CORRECT | DISCOVERABLE | 3 of 7 | 6 packages + root; apps/site and server Dockerfiles have CMD; root holds infra/media-worker/wrangler.jsonc.
B9c2a123f | CORRECT | DISCOVERABLE | 4 of 6 | core, cli, auto-publish exports; vscode main; site, server none.
Ba0b5fce9 | CORRECT | DISCOVERABLE | 28 of 32 | 4 exceptions match; metric names listed in docs/monitoring.md.
Ba0dceea1 | CORRECT | DISCOVERABLE | 34 of 34 | app/ files kebab-case (page, route, layout...).
Ba11e2491 | CORRECT | NON-TRIVIAL | 2 of 10 | lib/news.ts, lib/turso.ts import zod.
Ba4acd733 | CORRECT | VACUOUS | 0 of 47 | Expected of prompt files.
Ba4d39384 | CORRECT | DISCOVERABLE | 2 of 6 | fastify in server and vscode; manifests.
Ba655f650 | WRONG | - | 6 of 303 | N matches; M 303 vs 294 (off by 9).
Ba8077742 | CORRECT | DISCOVERABLE | 5 of 5 | agent/html/json/sarif/terminal *Reporter; file names.
Ba80b60db | WRONG | - | 42 of 143 (config files read plainly); 25 of 143 under the stems-only reading | next.config.ts, playwright.config.ts, sentry.client.config.ts are config files, yet are listed as exceptions; M 143 vs 136 also outside 2 percent.
Bae29818a | WRONG | - | ? of 19 | Same unit defect as B8488df56: 19 files in 'scripts' directories, not 8.
Bb3bab132 | CORRECT | NON-TRIVIAL | 55 of 517 | 517 vs 515 within 2 percent.
Bc81b6412 | CORRECT | DISCOVERABLE | 0 of 6 | Only outer dirs (apps/site api, server routes); no inner-layer dir in any package; file tree.
Bca0a734e | PATTERN | - | see pattern section | -
Bca98066f | CORRECT | DISCOVERABLE | 9 of 14 | db/ files; 5 snake_case migrations are exceptions.
Bcae664f3 | CORRECT | NON-TRIVIAL | 0 of 5 | Error classes in parse-response.ts, loader.ts, test-runner.ts, taint/loader.ts, license-fulfilment.ts.
Bd0da0991 | WRONG | - | 0 of 137 | Same 'checks' unit defect as B050bfebc (137 vs 133).
Bd2efc753 | WRONG | - | package reading as B6d841bf1 | "files in packages that make network calls": unit is every file of those packages; ambiguity against the claim.
Bde20a025 | CORRECT | DISCOVERABLE | 1 of 6 | packages/cli imports @modelcontextprotocol/sdk server; manifest.
Be5015cbe | CORRECT | VACUOUS | 0 of 14 | Expected.
Be887c79e | CORRECT | DISCOVERABLE | 10 of 10 | benchmarks/ files kebab-case.
Bf3b9ba18 | CORRECT | DISCOVERABLE | 1 of 6 | apps/site has CLAUDE.md and AGENTS.md; file tree.
Bf9a97a7a | CORRECT | NON-TRIVIAL | 1 of 34 | app/api/help/resend-key/validation.ts imports zod.
Bff00d13e | WRONG | - | 291 of 303 | 291 vs 282 and 303 vs 294 both outside 2 percent.

## Pattern faithfulness

blindId | verdict | recount | justification
--- | --- | --- | ---
Bca0a734e | FAITHFUL | deploy 3 of 7; container tooling 1 (Dockerfile); orchestration 1 (docker-compose.monitoring.yml) | Cites exactly the 3 signals and 1 anti-signal of the Multiple deployable services signature; thresholds (at least 3; at least 1; at least 1; at most 1 contradicts) match V11; weight 2+1+1=4 over 3 families meets minWeight 4/minFamilies 3; no quantifier words.

## Summary (sentences)

CORRECT 38, WRONG 16, UNVERIFIABLE 0 of 54. P = 38/54 = 70.4 percent. Values among CORRECT: NON-TRIVIAL 12, DISCOVERABLE 20, VACUOUS 6.
Defect classes in the WRONG set: unit scoped narrower than its text (scripts, checks, package-root, test-file M=294); relative clause "in packages that ..." read at file level; "config file" excluding *.config.* files; e2e/integration markers missed in file names; undefined "directory role".

## Pattern truth (scored only after every judgment above was written; truth-table-v1.md, sha256 5c46932671c2812f8e7bfbd9fd33fe8085dbe8de001817a71e85f262ace4ec77)

blindId | label | table verdict | truth
--- | --- | --- | ---
Bca0a734e | multi-deployable | yes | CORRECT (published label correct)

Recall (table 'yes' labels not published, reported not gated): package-per-module, plugin-microkernel, strategy-adapter, decorator-wrapper. Published 1 of 5 'yes' labels.
