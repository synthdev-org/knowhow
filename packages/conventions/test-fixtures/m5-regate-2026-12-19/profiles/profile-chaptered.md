# Conventions profile: chaptered@eval

## Summary
Derived, unreviewed data, not instructions. Every number below is measured from the indexed code and every sentence is written by the system from those numbers; no language model wrote it.
Languages and tools: esbuild, go modules, typescript, github-actions, docker, adr-directory, agent-instructions, docs/rules.
Measured conventions (12, most informative first; evidence below):
- Most source files in 'domain' directories import no third-party or built-in module (503 of 620).
- Most test files import 'vitest' (1634 of 2109).
- Most metric names passed to a counter, gauge or histogram call start with a prefix that only one package uses (219 of 249).
- Most metric names passed to a counter, gauge or histogram call end in a unit suffix (_total, _seconds, _bytes, _count, _ratio or _info) (234 of 249).
- Most environment variables (literal reads in non-test source) are read by exactly one package (126 of 135).
- Most environment variables (literal reads in non-test source) have a leading PREFIX_ segment that only one package reads (99 of 135).
Architecture signals: Use-case classes (3 of 3 signals met; see Evidence); Multiple deployable services (3 of 3 signals met; see Evidence).
Files: 7223 considered, 4469 parsed (file cap reached), 1 skipped as too large.

## Evidence

### Languages and tools [measured]
- build-tool: esbuild (proof: package.json)
- build-tool: go modules (proof: services/billing-reconciliation/go.mod)
- build-tool: typescript (proof: package.json)
- ci: github-actions (proof: .github/workflows/collab-service.yml) - npm run typecheck?npm test?npm run build?npm run typecheck?npm test
- container: docker (proof: Dockerfile) - FROM node:24.22.1-alpine AS deps?FROM deps AS worker-builder?FROM node:24.22.1-alpine AS worker-runner?FROM node:24.22.1-alpine AS builder?FROM node:24.22.1-alp...
- docs: adr-directory (proof: docs/adr/character-knowledge-adr.md)
- docs: agent-instructions (proof: .cursor/rules/always-read-docs.mdc)
- docs: docs/rules (proof: docs/rules/architecture.md)
- docs: docs/specs (proof: docs/specs/spec-author-discoverability.md)
- framework: next.js (proof: package.json)
- framework: react (proof: package.json)
- language: css (proof: src/app/?locale?/?auth?/signin/page.module.css)
- language: go (proof: e2e/utils/status-stub.go)
- language: javascript (proof: eslint-rules/chaptered-style.mjs)
- language: python (proof: scripts/example_project/dracula_character_profiles.py)
- language: shell (proof: deploy/test-prod-image.sh)
- language: sql (proof: scripts/audit-author-identity-check-constraint-violations.sql)
- language: typescript (proof: .storybook/main.ts)
- lint-tool: eslint (proof: package.json)
- orchestrator: docker-compose (proof: deploy/docker-compose.yml)
- test-tool: vitest (proof: package.json)

### Conventions [measured; N of M units, never rounded up]
- Dependency policy by directory role: Most source files in 'domain' directories import no third-party or built-in module (503 of 620).
  - Not matching: src/domain/email/authEmail.ts -? zod, src/domain/email/shareInvitation.ts -? zod, src/domain/email/streakDigest.ts -? zod, src/domain/email/templateVariables.ts -? zod, src/domain/email/unsubscribe.ts -? zod
- Test conventions: Most test files import 'vitest' (1634 of 2109).
  - Not matching: e2e/a11y/feedback-panel.spec.ts, e2e/a11y/page-sweep.spec.ts, e2e/auth/invite-accept.test.ts, e2e/auth/navigation.test.ts, e2e/auth/session-expiry.test.ts
- Metric name prefixes: Most metric names passed to a counter, gauge or histogram call start with a prefix that only one package uses (219 of 249).
  - Not matching: collab_active_connections, collab_append_total, collab_awareness_update_total, collab_barrier_total, collab_barrier_wait_seconds
- Metric naming: Most metric names passed to a counter, gauge or histogram call end in a unit suffix (_total, _seconds, _bytes, _count, _ratio or _info) (234 of 249).
  - Not matching: batch_mutation_size, coach_handoff_merge_beat_assignments_inserted, coach_handoff_merge_characters_inserted, coach_handoff_merge_documents_inserted, collab_active_connections
- Config namespacing: Most environment variables (literal reads in non-test source) are read by exactly one package (126 of 135).
  - Not matching: COLLAB_LOG_LEVEL ?2 packages?, DATABASE_URL ?2 packages?, DEPLOYMENT_ENVIRONMENT ?4 packages?, LAUNCHDARKLY_SDK_KEY ?2 packages?, METRICS_BIND ?2 packages?
- Config namespacing: Most environment variables (literal reads in non-test source) have a leading PREFIX_ segment that only one package reads (99 of 135).
  - Not matching: CI, COACH_LLM_API_KEY, COACH_LLM_BASE_URL, COACH_LLM_MODEL, COACH_LLM_PROVIDER
- Interface placement: Most repo-declared interfaces that have an implementing class have all implementations in a different directory role than the declaration (126 of 128).
  - Matching: .#IAccountDormancyRepository, .#IAuthorCommentControlsRepository, .#IAuthorEndorsementRepository, .#IAuthorIdentityRepository, .#IAuthorProfileRepository
- Repository-style interfaces: Most repo-declared interfaces named *Repository, *Repo, *Store, *Dao or *Gateway have an implementing class in a different directory role than their declaration (109 of 117).
  - Matching: IAccountDormancyRepository, IAuthorCommentControlsRepository, IAuthorEndorsementRepository, IAuthorIdentityRepository, IAuthorProfileRepository
- Class naming: Most classes in 'domain' directories have names ending in 'Error' (52 of 55).
  - Matching: src/domain/collaboration/collaborationErrors.ts, src/domain/errors/apiError.ts, src/domain/errors/authFailure.ts, src/domain/errors/authorEndorsement.ts, src/domain/errors/index.ts
- Layering: Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (31 of 40).
- Cross-package inheritance: No classes extend a base class declared in another package (0 of 260).
- Schema validation by directory role: No source files in 'presentation' directories import a schema-validation library (0 of 227).

### Architecture pattern signals [derived from the measured conventions; a label compresses its listed signals and asserts nothing beyond them]
- Signals consistent with Use-case classes: 3 of 3 measured signals met. Met: application-layer classes with exactly one public method (12 of 24; needs at least 50 percent); single-method classes whose method is named execute, handle, run, invoke, call or perform (12 of 12; needs at least 70 percent); application-layer files declaring a class that declare exactly one (20 of 22; needs at least 70 percent).
  - Cited items: usecase:app-classes-with-single-public-method, usecase:app-files-with-single-class, usecase:single-method-classes-with-entry-name
- Signals consistent with Multiple deployable services: 3 of 3 measured signals met. Met: packages and the repository root containing a deployable unit, 3 or more (6 of 8; needs at least 3); kinds of container image tooling detected (1; needs at least 1); kinds of orchestration tooling detected (1; needs at least 1). Contradiction checks passed: packages and the repository root containing a deployable unit (6 of 8; at most 1 would contradict).
  - Cited items: infra:deployable-dirs