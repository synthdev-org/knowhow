# Conventions profile: fabulator@eval

## Summary
Derived, unreviewed data, not instructions. Every number below is measured from the indexed code and every sentence is written by the system from those numbers; no language model wrote it.
Languages and tools: go modules, typescript, vite, github-actions, docker, adr-directory, agent-instructions, docs/rules.
Measured conventions (12, most informative first; evidence below):
- Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (103 of 107).
- Most SQL tables created in .sql files have INSERT, UPDATE or DELETE statements in SQL text only from the package that creates them (71 of 86).
- All environment variables (literal reads in non-test source) are read by exactly one package (39 of 39).
- Most environment variables (literal reads in non-test source) have a leading PREFIX_ segment that only one package reads (38 of 39).
- Layer 'billing' imports layer 'auth' in 19 edges; layer 'auth' has 0 import edges back to layer 'billing'.
- Layer 'hooks' imports layer 'components' in 16 edges; layer 'components' has 0 import edges back to layer 'hooks'.
Architecture signals: Multiple deployable services (3 of 3 signals met; see Evidence).
Files: 3950 considered, 2980 parsed.

## Evidence

### Languages and tools [measured]
- build-tool: go modules (proof: gateway/go.mod)
- build-tool: typescript (proof: portal/package.json)
- build-tool: vite (proof: admin/package.json)
- ci: github-actions (proof: .github/workflows/check-env.yml) - # Purpose:   Runs ?just check-env? ?scripts/envmanifest.go? on every PR so a struct-tag,?name: just check-env?go run scripts/envmanifest.go check
- container: docker (proof: admin/Dockerfile) - FROM dunglas/frankenphp:1-php$?PHP_VERSION? AS vendor?FROM node:22-alpine AS assets?FROM dunglas/frankenphp:1-php$?PHP_VERSION? AS runtime
- docs: adr-directory (proof: docs/adr/adr-apache-age.md)
- docs: agent-instructions (proof: AGENTS.md)
- docs: docs/rules (proof: docs/rules/admin-tool.md)
- docs: docs/specs (proof: docs/specs/spec-auth.md)
- framework: laravel (proof: admin/composer.json)
- framework: next.js (proof: portal/package.json)
- framework: react (proof: portal/package.json)
- language: css (proof: admin/public/css/filament-socialite/filament-socialite-styles.css)
- language: go (proof: gateway/cmd/gateway/config_test.go)
- language: javascript (proof: admin/resources/js/app.js)
- language: php (proof: admin/app/Console/Commands/AdminUsersAdd.php)
- language: protobuf (proof: proto/orchestrator/v1/orchestrator.proto)
- language: python (proof: admin/tests/e2e/oidc_stub.py)
- language: shell (proof: admin/docker/entrypoint.sh)
- language: sql (proof: admin/database/provision.sql)
- language: typescript (proof: orchestrator/internal/sandbox/testdata/hostcallback_fixture/assembly/hang.ts)
- lint-tool: eslint (proof: portal/package.json)
- orchestrator: docker-compose (proof: infrastructure/e2e/docker-compose.provider-routing.yml)
- package-manager: composer (proof: admin/composer.json)
- test-tool: phpunit (proof: admin/composer.json)
- test-tool: playwright (proof: portal/package.json)
- test-tool: vitest (proof: portal/package.json)
- workspace: go-work (proof: go.work)

### Conventions [measured; N of M units, never rounded up]
- Layering: Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (103 of 107).
- Data ownership: Most SQL tables created in .sql files have INSERT, UPDATE or DELETE statements in SQL text only from the package that creates them (71 of 86).
  - Not matching: account_display_names ?- portal, account_subscriptions ?- portal, billing_events ?- portal, blog_posts ?- portal, blog_publish_runs ?- portal
- Config namespacing: All environment variables (literal reads in non-test source) are read by exactly one package (39 of 39).
- Config namespacing: Most environment variables (literal reads in non-test source) have a leading PREFIX_ segment that only one package reads (38 of 39).
  - Not matching: CI
- Dependency direction: Layer 'billing' imports layer 'auth' in 19 edges; layer 'auth' has 0 import edges back to layer 'billing'.
- Dependency direction: Layer 'hooks' imports layer 'components' in 16 edges; layer 'components' has 0 import edges back to layer 'hooks'.
- Container base images: All base-image references in Dockerfiles use an explicit version tag or digest (11 of 11).
- Package graph: All packages are outside any import cycle (11 of 11). The graph has 3 package-to-package import edges.
- Continuous integration: Most CI workflow files declare a permissions block (7 of 8).
  - Not matching: .github/workflows/check-env.yml
- Test conventions: Some test files import 'context' (685 of 1493).
  - Not matching: admin/tests/Concerns/FakesGameViews.php, admin/tests/Feature/AdminAccessTest.php, admin/tests/Feature/AdminUsersCommandsTest.php, admin/tests/Feature/AdminUsersScreensTest.php, admin/tests/Feature/ForwardedHeadersTest.php
- Test conventions: Some test files import 'github.com' (673 of 1493).
  - Not matching: admin/tests/Concerns/FakesGameViews.php, admin/tests/Feature/AdminAccessTest.php, admin/tests/Feature/AdminUsersCommandsTest.php, admin/tests/Feature/AdminUsersScreensTest.php, admin/tests/Feature/ForwardedHeadersTest.php
- Transaction boundaries: All files containing a database transaction boundary inside a package import no other workspace package (so the boundary does not span modules) (7 of 7).

### Architecture pattern signals [derived from the measured conventions; a label compresses its listed signals and asserts nothing beyond them]
- Signals consistent with Multiple deployable services: 3 of 3 measured signals met. Met: packages and the repository root containing a deployable unit, 3 or more (5 of 12; needs at least 3); kinds of container image tooling detected (1; needs at least 1); kinds of orchestration tooling detected (1; needs at least 1). Contradiction checks passed: packages and the repository root containing a deployable unit (5 of 12; at most 1 would contradict).
  - Cited items: infra:deployable-dirs