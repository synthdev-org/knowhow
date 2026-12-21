# Blind judge: seaworthy (gate M5, rubric v4)

Agent-assessed 2026-12-19; owner may overrule.

Verification before scoring (sha256sum, all match V0 and the frozen value):
- rubric-v4-addendum.md e8cf67d3ab0704eed93e4ae6035817cd6b92fde58c8fa5889cb0265bdac32850
- rubric-knowhow.md ceecf3d419839eae862acc343cc9cbf6e25c2694a57804d7fcfecdbcaf06e4f2
- rubric-holdout.md 6e954f4a276988999ebff31f68d122783001ee437d8bf5a4d3f6d2d4d965878b
- rubric-v2-addendum.md 6cc84415f4e3e40c1643aaabcc6da25198fa4876f0aaf532e9bbe19e389187ef
- rubric-v3-addendum.md aeb88ac4051013f76578a84cb85a2d069e888bacd6d7691e4b7f5c83fbde23a4

Inputs: /tmp/claude-1000/s/436470015581/scratchpad/p7/run/blind-seaworthy.json (58 items: 57 sentences, 1 pattern line), checkout /home/andy/projects/seaworthy at HEAD d44dee21402ddb6f59a0e9605475d14c62dff082 (read-only), the frozen rubric and its appendix. No harness map, universe file, truth table, profile or extractor source read before this section was written.

Recount scope: git-tracked files; `fixtures/` (scanner sample repos, 10k files) and `docs/` excluded; non-test = not matching the appendix TEST_NAME regex; packages = the six pnpm workspace packages (apps/site, packages/auto-publish, packages/cli, packages/core, packages/vscode, server). Recount scripts: /tmp/claude-1000/s/436470015581/scratchpad/p7/judge/sw/u.py (regex imports, comment/string stripping for env and console reads).

Value labels applied by the V3 definitions literally: an absence statement that needs content to establish and does not hold of every repository is NON-TRIVIAL even when its information value is low (noted "low value").

## Judgments

blindId | verdict | value | recount N M | justification
---|---|---|---|---
B080e8484 | CORRECT | DISCOVERABLE | 4 6 | auto-publish, cli, core (exports), vscode (main); site and server have none. Manifest-visible.
B12c1fae3 | WRONG (pattern: UNFAITHFUL) | - | deploy token 2 7 (stated 1 6) | Failing token "packages and the repository root containing a deployable unit (1 of 6)": apps/site/Dockerfile ends `CMD ["node", "apps/site/server.js"]` and server/Dockerfile `CMD ["node", "dist/index.js"]`, so N=2 (3 if root counts infra/media-worker/wrangler.jsonc) and M=7 with the root. Other tokens: workspace packages 6 ok; packages outside a cycle 6 of 6 ok (edges cli->core, vscode->core, server->auto-publish); env vars read by one package recount 61 of 73 (root files outside every package) ok within 2%; cross-package imports via public entry recount 25 bare-specifier imports (stated 24, outside 2% of 24) plus deep relative imports packages/vscode/src/test-e2e/license-server-node.ts -> ../../../../server/src/index.js not through the entry. Thresholds match the appendix signature; no forbidden quantifier.
B17e62979 | CORRECT | DISCOVERABLE | 56 56 | Every apps/site/src/components file stem is PascalCase. Shown by names.
B1c5d164b | CORRECT | NON-TRIVIAL | 0 30 | 30 classes; only extends are AstCache/DepCache -> FileCache (same package) and 5 x Error.
B1c91dfc8 | CORRECT | NON-TRIVIAL | 0 11 | No zod/joi/yup/ajv/etc import in packages/core/src/reporting. Low value.
B24801de0 | CORRECT | NON-TRIVIAL | 2 34 | Only app/rss.xml/route.ts and app/sitemap.ts have no bare (non-relative, non-`@/` alias) import.
B271ccf0c | WRONG | - | 3 19 | Unit mis-scoped: root `scripts/` (11 JS/TS files, e.g. scripts/profile-run.ts, scripts/validate-sarif.mjs) is a 'scripts' directory but is excluded; recount includes scripts/build-check-manifest.mts with no bare import.
B29d6bb58 | WRONG | - | 0 19 | Same unit mis-scope as above: M=19 with root scripts/, stated 8.
B2bb03009 | CORRECT | DISCOVERABLE | 1 6 | apps/site/CLAUDE.md and AGENTS.md; no other package root has one. File tree.
B2e9c1d6c | CORRECT | NON-TRIVIAL | 2 6 | Error classes only in packages/core (LLMResponseError, LoaderError, TestFileError, TaintLoaderError) and server (LicenseFulfilmentError).
B32d75daa | CORRECT | NON-TRIVIAL | 2 10 | apps/site/src/lib/news.ts and turso.ts import zod.
B4a6fc73d | WRONG | - | 34 34 | "lower-case names": global-error.tsx and global-not-found.tsx are lower-case names; the claim treats only single-word stems as lower-case (resolved against the claim, V2).
B4fb01767 | CORRECT | NON-TRIVIAL | 0 47 | No schema-validation import in prompts. Low value.
B5175ba42 | CORRECT | NON-TRIVIAL | 1 34 | Only app/api/help/resend-key/validation.ts imports zod.
B5661db74 | CORRECT | NON-TRIVIAL | 0 10 | No schema-validation import in benchmarks. Low value.
B5df4a7dd | WRONG | - | 57 57 | All 57 package-root/src-root file names are lower-case (cover-image.ts, fail-closed.ts are lower-case); stated 41 counts only single-word stems.
B68223d4d | CORRECT | NON-TRIVIAL | 3 8 | 8 implementers (2 CredentialProvider, 6 LLMProvider); Budgeted, CircuitBreaker, RateLimited take `inner: LLMProvider`.
B68ccdb89 | CORRECT | NON-TRIVIAL | 6 20 | 20 classes with constructor params; AutoPublishLLMClient, LicenseClient, Budgeted, CircuitBreaker, RateLimited, MockLLMProvider take a repo interface. Note: LoaderError/TaintLoaderError take `LoadError[]` (array of a non-exported interface), read as not "an interface parameter".
B709c122b | WRONG | - | 2 7 | apps/site/Dockerfile has `CMD ["node", "apps/site/server.js"]` and is not counted; unit includes the repository root so M=7.
B73dcd1d0 | CORRECT | DISCOVERABLE | 0 34 | apps/site manifest declares no workspace dependency; no app file imports one.
B75f93cf4 | CORRECT | NON-TRIVIAL | 0 20 | 20 `uses:` lines in .github/workflows/ci.yml, all `@v4` tags, none a 40-hex SHA.
B796ab708 | CORRECT | DISCOVERABLE | 0 6 | No package has an inner-layer dir; site has api/, server has routes/ only. File tree.
B7cbbe881 | WRONG | - | 130 137 | 'checks' dirs also include apps/site/src/app/checks/ and app/[locale]/checks/ (4 page.tsx files): M=137 (off by 4, over 2%); and 7 single-word stems (manifest.ts, confidence.ts...) are kebab-case under the inclusive reading (134 of 137).
B7ee3fa7a | CORRECT | DISCOVERABLE | 5 5 | Agent/HTML/JSON/Sarif/TerminalReporter; file names already say -reporter.
B8404d042 | CORRECT | NON-TRIVIAL | 2 8 | cli fs-credential-provider.ts and vscode secret-credential-provider.ts import @seaworthy/core.
B86090e0d | WRONG | - | 10 10 | bench.ts and index.ts are single-word lower-case stems, which are valid kebab-case; resolved against the claim.
B86a6551c | CORRECT | NON-TRIVIAL | 0 7 | All 7 server/src/routes files import fastify/zod/crypto/etc. Low value.
B87d872ab | WRONG | - | 11 11 | curate.ts, types.ts, tokens/chalk.ts, tokens/text.ts are single-word kebab-case; resolved against the claim.
B8b7258e0 | CORRECT | DISCOVERABLE | 6 6 | Anthropic, Budgeted, CircuitBreaker, RateLimited, MockLLM, OpenAI ...Provider. Names.
B8bacfa12 | WRONG | - | 47 47 | Every prompts file name is lower-case (data-exposure.composite-pii.ts is lower-case); stated 39.
B8bdef842 | CORRECT | DISCOVERABLE | 2 6 | apps/site and server import prom-client; both manifests declare it and no other does.
B8d62a236 | WRONG | - | 0 137 | M mis-scoped: 4 files under apps/site/src/app/**/checks/ are in 'checks' directories (137 vs 133, over 2%).
B8ea76872 | CORRECT | NON-TRIVIAL | 217 499 | Non-index JS/TS non-test files with a same-stem .test/.spec beside them; M within 2%.
B90d45ccc | WRONG | - | 5 5 | apps/site has next.config.ts, playwright.config.ts, sentry.client.config.ts (config files under the plain reading); the claim counts it as lacking one.
B9f6c62b4 | CORRECT | NON-TRIVIAL | 0 5 | The 5 error classes live in parse-response.ts, rules/loader.ts, test-runner.ts, taint/loader.ts, license-fulfilment.ts.
Ba108379c | CORRECT | NON-TRIVIAL | 7 8 | Only vscode secret-credential-provider.ts imports a bare module (vscode).
Bb67db920 | WRONG | - | 35 138 | M 138 ok (2%); N wrong: reads in next.config.ts (1), playwright.config.ts (6), sentry.client.config.ts (3) are in config files but are listed as exceptions; plain-reading N=35.
Bb7108693 | WRONG | - | 5 8 | Unit mis-scoped: packages/core/src/copy/index.ts (listed as satisfying) only holds remediation strings mentioning fetch; prompts/resilience.* hold regex/prompt text; none make network calls. Real callers: resend-key/route.ts, ResendKeyForm.tsx, bugreport.ts, update-notifier.ts, license/client.ts, server/src/utils.ts, vscode test-e2e helpers/license.ts (node:http), media-worker; timeout in 5.
Bb8bfa34d | CORRECT | NON-TRIVIAL | 0 5 | All 5 error classes extend built-in Error.
Bba22d71e | WRONG | - | 2 24 (15 if built-ins excluded) | "third-party modules" include built-ins (child_process, fs, path...) per the claim's own examples; under the plain reading M=15. Even counting built-ins, node:http and http are one module (M=24, off by 1 over 2%).
Bc22cb59c | CORRECT | NON-TRIVIAL | 3 6 | site, core, server import zod; cli declares zod in its manifest but never imports it, so not manifest-discoverable.
Bc4914c6c | WRONG | - | 291 303 | 303 git-tracked test files (the same repo's other sentences say 303); 291 import vitest. Stated 282 of 294.
Bc5247f92 | CORRECT | NON-TRIVIAL | 14 88 | 88 files with exactly one class/interface; 14 name matches; M within 2%.
Bcf13e003 | WRONG | - | 1 6 | packages/vscode's only fastify import is `import type { FastifyInstance }` in test-e2e/license-server-node.ts, an e2e harness starting the server; vscode implements no REST API. Property stronger than measured.
Bcff8507d | CORRECT | NON-TRIVIAL | 0 7 | No server route imports @seaworthy/auto-publish. Low value.
Bd3596a54 | WRONG | - | 287 303 | Files with a marker in name or directory: license/e2e.test.ts, sarif-integration.test.ts, environment-contract.test.ts, integration.test.ts, paddle-webhook-e2e.test.ts, 5 under vscode src/test-e2e/, 6 under apps/site/tests/e2e: 16, not 6.
Bd41251c0 | CORRECT | NON-TRIVIAL | 55 515 | 55 files call console.*; M 515 (JS/TS non-test, .mts excluded).
Bd5c977ac | CORRECT | NON-TRIVIAL | 0 14 | No schema-validation import in server/src/db. Low value.
Bd8ff2ea3 | CORRECT | DISCOVERABLE | 3 6 | cli, core, server import jose; exactly the manifests that declare it.
Bdac8ade0 | CORRECT | NON-TRIVIAL | 32 32 | First-token prefixes (auto, http, license, news, site, node...) each used by one package. Low value: each package defines metrics in one file.
Be5e8c897 | WRONG | - | 23 303 | N ok; M is 303 test files, not 294 (off by 9).
Be65b9279 | WRONG | - | 6 303 | N ok; M is 303, not 294.
Be8cb008e | WRONG | - | 9 14 | connection.ts, migrate.ts, runner.ts are single-word kebab-case; resolved against the claim.
Bf7607011 | WRONG | - | 5 8 | Same mis-scope as Bb7108693 (copy/index.ts and prompt text files counted); no DB .query files.
Bf9bdc816 | WRONG | - | 13 303 | e2e markers also in license/e2e.test.ts, paddle-webhook-e2e.test.ts and 5 files under packages/vscode/src/test-e2e/.
Bfac3f077 | CORRECT | NON-TRIVIAL | 0 56 | No schema-validation import in components. Low value.
Bfdf4496f | CORRECT | NON-TRIVIAL | 28 32 | 32 names in server/src/observability/metrics.ts and apps/site/src/lib/metrics.ts; the 4 listed lack a unit suffix.
Bff28a122 | CORRECT | DISCOVERABLE | 1 6 | packages/cli imports @modelcontextprotocol/sdk/server; README documents the built-in MCP server.

## Counts (written before opening the truth table)

- Sentences scored: 57. CORRECT 35, WRONG 22, UNVERIFIABLE 0 (P = 35/57 = 61.4%).
- Value labels over CORRECT: NON-TRIVIAL 25, DISCOVERABLE 10, VACUOUS 0.
- Pattern lines: 1 published (Modular monolith). Faithfulness: 0 of 1 FAITHFUL (UNFAITHFUL on the deploy-unit token).
- Systematic defects seen: (1) case-class property text ("lower-case", "kebab-case") does not say the classes are exclusive, so single-word and hyphenated lower-case names are miscounted (7 sentences); (2) 'checks'/'scripts' role units drop files a plain reading includes (root scripts/, app/**/checks/); (3) "test files" denominator differs between templates (294 vs 303); (4) text-only files (copy strings, prompt text) counted as making network calls; (5) apps/site Dockerfile CMD missed.
- Rediscovery (V7): not applicable to seaworthy (rule table is knowhow-only): NONE.

## Pattern truth (written after all judgments above)

Source: packages/conventions/test-fixtures/m2-rubrics/truth-table-v1.md, section "Ground truth: seaworthy" (opened only after the judgments and counts above were written).

blindId | published label | table verdict | truth score
---|---|---|---
B12c1fae3 | Modular monolith | no ("Not a single deployable with enforced module boundaries; several separately built/deployed artifacts") | WRONG (no)

- Truth precision on seaworthy: 0 of 1 published labels correct.
- Recall (reported, not gated): table `yes` labels not published: package-per-module, plugin-microkernel, multi-deployable, strategy-adapter, decorator-wrapper (0 of 5 recalled). The missed apps/site Dockerfile CMD (deploy-unit count 1 instead of 2-3) is consistent with multi-deployable being withheld and modular-monolith published instead.
