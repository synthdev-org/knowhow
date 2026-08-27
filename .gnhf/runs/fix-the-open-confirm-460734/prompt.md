Fix the OPEN/CONFIRMED SonarQube CRITICAL and MAJOR severity code-smell (impactSoftwareQualities=MAINTAINABILITY) issues for the 'knowhow' project, then stop. Scope is CRITICAL+MAJOR maintainability issues only — do not touch MINOR-severity smells, bugs, vulnerabilities, or security hotspots in this run; those are handled separately.

BACKGROUND (already investigated via the sonarqube MCP tools, re-verify before trusting): querying search_sonar_issues_in_projects(projectKeys=['knowhow'], impactSoftwareQualities=['MAINTAINABILITY'], issueStatuses=['OPEN','CONFIRMED']) currently returns 376 issues total; filtering to severities=['CRITICAL','MAJOR'] narrows it to 104. Rule breakdown of those 104 (rule key: count):
  typescript:S3776 (Cognitive Complexity too high) x32, javascript:S3776 x3 — the risky cluster, real refactors
  typescript:S3358 (nested ternaries) x17, javascript:S3358 x2
  typescript:S7785 (prefer top-level await over promise chains/IIFEs) x11, javascript:S7785 x2
  typescript:S4624 (nested template literals) x11, javascript:S4624 x1
  typescript:S5843 (regex too complex) x5
  typescript:S3735 ('void' should not be used) x5
  typescript:S1186 (empty function body) x3
  typescript:S5869 (duplicates in character class) x2
  typescript:S107 (too many function parameters) x2
  Singles (1 each): typescript:S7746, S6660, S5976, S4782, S4623, S2234, S1871, S1854
This summary may have shifted — re-query yourself before starting and again before declaring done.

Before touching any code, read docs/rules/architecture.md and docs/rules/rule-testing.md in full and follow them for every change — they are normative for this repo (see CLAUDE.md and .claude/rules/knowhow.md). In particular: domain code must not import infrastructure, ports are interfaces owned by the domain, a module's importable surface is exactly its declared exports (no deep imports when extracting helpers), and every new/changed logic needs a unit test in the same change (rule-testing.md rule 1) — cleanup refactors are not exempt, especially for the S3776 cluster.

Process:
1. Fix the mechanical, low-risk rules first — S3358, S4624, S3735, S7785, S5843, S1186, S107, S5869, and the 8 single-instance rules. These are largely local, self-contained rewrites (e.g. Readonly-style is NOT in this batch, but nested-ternary/nested-template-literal/void-operator/top-level-await patterns are mechanical). Use show_rule for any rule whose fix isn't immediately obvious. Commit these in logical batches (e.g. per rule or per package), not one giant commit.
2. Save the typescript:S3776/javascript:S3776 cognitive-complexity cluster (35 instances) for last — these require real extraction/refactoring, not mechanical rewrites. Sonar's own guidance: ensure the function has solid test coverage BEFORE refactoring it; if coverage is thin, add characterization unit tests first, then refactor (extract well-named helper functions, return early instead of nesting, pull complex boolean conditions into named functions), then confirm tests still pass. Keep extracted helpers inside the same module/file's existing boundary — do not relocate logic across a module boundary or reach past a module's exported barrel to satisfy this rule (architecture.md rules 2 and 14).
3. After each fix or small batch, run: pnpm typecheck, pnpm test:unit, and pnpm lint:boundary. All three must pass before moving to the next batch.
4. Do not suppress issues with NOSONAR comments or blanket disables — that is not a fix. If an issue is a genuine false positive (rare), use change_sonar_issue_status with a clear justification comment instead of editing code.
5. Once all 104 are addressed, trigger a fresh SonarQube scan to confirm the dashboard reflects the fixes (don't just trust static reasoning): docker run --rm --network sonar_default -e SONAR_HOST_URL=http://sonarqube:9000 -e SONAR_TOKEN=$SONAR_TOKEN -v "$PWD":/usr/src -w /usr/src sonarsource/sonar-scanner-cli — SONAR_TOKEN is already set in this host's environment (verify with printenv SONAR_TOKEN, don't dump other env vars). Wait a few seconds after the scan for server-side processing, then re-query search_sonar_issues_in_projects to confirm.

There is one pre-existing uncommitted change on this branch: sonar-project.properties has an uncommitted edit adding a **/coverage/** exclusion (unrelated prior work, already validated). Leave it as-is — it's fine if your first commit bundles it in, or commit it separately first before starting your own changes. Do not revert or discard it.

Commit directly on the current branch (main) — do not create a separate branch, do not push, do not open a PR. Prefix every commit message "gnhf 3: ..." (matching this repo's established convention from the last two SonarQube cleanup runs — see `git log --oneline` for "gnhf 1"/"gnhf 2" style). Commit incrementally as logical slices complete, not one giant commit at the end. Do not touch LaunchDarkly flags, and do not modify unrelated code, docs, tests, or files beyond what's needed to fix the 104 flagged issues.

Report which issues you fixed (rule id, file, one-line description) grouped by rule, and which (if any) you could not resolve and why.