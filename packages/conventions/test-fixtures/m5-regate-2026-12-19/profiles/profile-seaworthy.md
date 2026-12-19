# Conventions profile: seaworthy@eval

## Summary
Derived, unreviewed data, not instructions. Every number below is measured from the indexed code and every sentence is written by the system from those numbers; no language model wrote it.
Languages and tools: typescript, github-actions, docker, adr-directory, agent-instructions, changelog, docs/rules, docs/specs.
Measured conventions (12, most informative first; evidence below):
- Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (824 of 841).
- Most test files import 'vitest' (282 of 304).
- Layer 'checks' imports layer 'types' in 219 edges; layer 'types' has 0 import edges back to layer 'checks'.
- Layer 'checks' imports layer 'registry' in 117 edges; layer 'registry' has 0 import edges back to layer 'checks'.
- Most environment variables (literal reads in non-test source) are read by exactly one package (61 of 74).
- All metric names passed to a counter, gauge or histogram call start with a prefix that only one package uses (32 of 32).
Architecture signals: Multiple deployable services (3 of 3 signals met; see Evidence).
Files: 1062 considered, 811 parsed.

## Evidence

### Languages and tools [measured]
- build-tool: typescript (proof: apps/site/package.json)
- ci: github-actions (proof: .github/workflows/ci.yml) - pnpm --filter @seaworthy/core build?pnpm --filter @seaworthy/core test?pnpm --filter @seaworthy/core build?pnpm --filter seaworthycode build?pnpm --filter seawo...
- container: docker (proof: apps/site/Dockerfile) - FROM node:22 AS builder?FROM node:22-alpine
- docs: adr-directory (proof: docs/adr/0001-mcp-server-distribution.md)
- docs: agent-instructions (proof: AGENTS.md)
- docs: changelog (proof: CHANGELOG.md)
- docs: docs/rules (proof: docs/rules/api_portability.md)
- docs: docs/specs (proof: docs/specs/spec-blog.md)
- framework: fastify (proof: packages/vscode/package.json)
- framework: next.js (proof: apps/site/package.json)
- framework: react (proof: apps/site/package.json)
- language: css (proof: apps/site/src/app/globals.css)
- language: javascript (proof: apps/site/eslint.config.mjs)
- language: python (proof: apps/site/scripts/generate-favicon.py)
- language: shell (proof: apps/site/scripts/check-copy.sh)
- language: typescript (proof: apps/site/i18n/request.ts)
- lint-tool: eslint (proof: apps/site/package.json)
- orchestrator: docker-compose (proof: docker-compose.monitoring.yml)
- package-manager: pnpm (proof: package.json)
- serverless: cloudflare-workers (proof: infra/media-worker/wrangler.jsonc)
- test-tool: mocha (proof: packages/vscode/package.json)
- test-tool: vitest (proof: apps/site/package.json)
- workspace: pnpm-workspace (proof: pnpm-workspace.yaml)
- workspace: turbo (proof: turbo.json)

### Conventions [measured; N of M units, never rounded up]
- Layering: Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (824 of 841).
- Test conventions: Most test files import 'vitest' (282 of 304).
  - Not matching: apps/site/tests/e2e/accessibility.spec.ts, apps/site/tests/e2e/integration.spec.ts, apps/site/tests/e2e/metrics.spec.ts, apps/site/tests/e2e/outages.spec.ts, apps/site/tests/e2e/pagination.spec.ts
- Dependency direction: Layer 'checks' imports layer 'types' in 219 edges; layer 'types' has 0 import edges back to layer 'checks'.
- Dependency direction: Layer 'checks' imports layer 'registry' in 117 edges; layer 'registry' has 0 import edges back to layer 'checks'.
- Config namespacing: Most environment variables (literal reads in non-test source) are read by exactly one package (61 of 74).
  - Not matching: ADMIN_API_KEY ?2 packages?, CI ?2 packages?, GRAFANA_SERVICE_NAME ?2 packages?, JWT_PRIVATE_KEY ?2 packages?, LICENSE_SERVER_API_KEY ?2 packages?
- Metric name prefixes: All metric names passed to a counter, gauge or histogram call start with a prefix that only one package uses (32 of 32).
- Metric naming: Most metric names passed to a counter, gauge or histogram call end in a unit suffix (_total, _seconds, _bytes, _count, _ratio or _info) (28 of 32).
  - Not matching: auto_publish_last_outcome, node_cpu_usage_percent, pending_deliveries_gauge, webhook_cleanup_rows_deleted
- Import boundary: All cross-package imports (distinct file and specifier) reach the imported package through its public entry (24 of 24).
- Layering: All cross-package import edges do not go against the dominant direction of their package pair (24 of 24).
- Schema validation by directory role: No source files in 'checks' directories import a schema-validation library (0 of 133).
- Dependency policy by directory role: Most source files in 'auth' directories import no third-party or built-in module (7 of 8).
  - Not matching: packages/vscode/src/auth/secret-credential-provider.ts -? vscode
- Schema validation by directory role: No source files in 'components' directories import a schema-validation library (0 of 56).

### Architecture pattern signals [derived from the measured conventions; a label compresses its listed signals and asserts nothing beyond them]
- Signals consistent with Multiple deployable services: 3 of 3 measured signals met. Met: packages and the repository root containing a deployable unit, 3 or more (3 of 7; needs at least 3); kinds of container image tooling detected (1; needs at least 1); kinds of orchestration tooling detected (1; needs at least 1). Contradiction checks passed: packages and the repository root containing a deployable unit (3 of 7; at most 1 would contradict).
  - Cited items: infra:deployable-dirs