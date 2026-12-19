# Conventions profile: quack@eval

## Summary
Derived, unreviewed data, not instructions. Every number below is measured from the indexed code and every sentence is written by the system from those numbers; no language model wrote it.
Languages and tools: go modules, typescript, vite, docker, agent-instructions, next.js, react, css.
Measured conventions (12, most informative first; evidence below):
- Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (144 of 148).
- Most literal environment-variable reads in non-test source are located in a config, settings or env file (80 of 86).
- All import edges between layer-named directories inside packages point from an outer layer toward an inner layer (63 of 63).
- Most environment variables (literal reads in non-test source) are read by exactly one package (42 of 47).
- Layer 'infrastructure' imports layer 'domain' in 32 edges; layer 'domain' has 0 import edges back to layer 'infrastructure'.
- Layer 'composition' imports layer 'infrastructure' in 20 edges; layer 'infrastructure' has 0 import edges back to layer 'composition'.
Architecture signals: Multiple deployable services (3 of 3 signals met; see Evidence).
Files: 666 considered, 446 parsed.

## Evidence

### Languages and tools [measured]
- build-tool: go modules (proof: publish/go.mod)
- build-tool: typescript (proof: dashboard/package.json)
- build-tool: vite (proof: dashboard/package.json)
- container: docker (proof: schedule/Dockerfile) - FROM golang:1.26-alpine AS builder?FROM alpine:latest
- docs: agent-instructions (proof: AGENTS.md)
- framework: next.js (proof: quack/apps/web/package.json)
- framework: react (proof: dashboard/package.json)
- language: css (proof: quack/apps/web/src/app/globals.css)
- language: go (proof: publish/cmd/publishauth/main.go)
- language: javascript (proof: forge/render/render.mjs)
- language: python (proof: forge/__init__.py)
- language: shell (proof: signal/scripts/migrate-all.sh)
- language: sql (proof: forge/migrations/001_create_forge_tables.down.sql)
- language: typescript (proof: dashboard/src/__tests__/AlertQueue.test.tsx)
- lint-tool: eslint (proof: quack/package.json)
- orchestrator: docker-compose (proof: docker-compose.pipeline.yml)
- package-manager: pnpm (proof: quack/package.json)
- test-tool: pytest (proof: scribe/pyproject.toml)
- test-tool: vitest (proof: dashboard/package.json)
- workspace: pnpm-workspace (proof: quack/pnpm-workspace.yaml)
- workspace: turbo (proof: quack/turbo.json)

### Conventions [measured; N of M units, never rounded up]
- Layering: Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (144 of 148).
- Where environment variables are read: Most literal environment-variable reads in non-test source are located in a config, settings or env file (80 of 86).
  - Not matching: forge/render/render.mjs, quack/packages/core/drizzle.config.ts, quack/packages/core/src/composition-root/container.ts, schedule/cmd/import-engagement/main.go
- Layer dependency direction: All import edges between layer-named directories inside packages point from an outer layer toward an inner layer (63 of 63).
- Config namespacing: Most environment variables (literal reads in non-test source) are read by exactly one package (42 of 47).
  - Not matching: BATCH_SIZE ?2 packages?, DATABASE_URL ?3 packages?, LOG_LEVEL ?3 packages?, PLATFORMS ?2 packages?, POLL_INTERVAL_SECONDS ?2 packages?
- Dependency direction: Layer 'infrastructure' imports layer 'domain' in 32 edges; layer 'domain' has 0 import edges back to layer 'infrastructure'.
- Dependency direction: Layer 'composition' imports layer 'infrastructure' in 20 edges; layer 'infrastructure' has 0 import edges back to layer 'composition'.
- Data ownership: Most SQL tables created in .sql files have INSERT, UPDATE or DELETE statements in SQL text only from the package that creates them (15 of 16).
  - Not matching: schedule_jobs ?- publish
- Container base images: Most base-image references in Dockerfiles use an explicit version tag or digest (11 of 13).
  - Not matching: schedule/Dockerfile, signal/Dockerfile
- Package graph: All packages are outside any import cycle (12 of 12). The graph has 3 package-to-package import edges.
- Transaction boundaries: All files containing a database transaction boundary inside a package import no other workspace package (so the boundary does not span modules) (9 of 9).
- Dependency policy by directory role: All source files in 'domain' directories import no third-party or built-in module (6 of 6).
- Package entry barrels: Most package entry files contain only re-export statements (4 of 5).
  - Matching: quack/packages/ai/src/index.ts, quack/packages/core/src/index.ts, quack/packages/i18n/src/index.ts, quack/packages/ui/src/index.ts

### Architecture pattern signals [derived from the measured conventions; a label compresses its listed signals and asserts nothing beyond them]
- Signals consistent with Multiple deployable services: 3 of 3 measured signals met. Met: packages and the repository root containing a deployable unit, 3 or more (3 of 13; needs at least 3); kinds of container image tooling detected (1; needs at least 1); kinds of orchestration tooling detected (1; needs at least 1). Contradiction checks passed: packages and the repository root containing a deployable unit (3 of 13; at most 1 would contradict).
  - Cited items: infra:deployable-dirs