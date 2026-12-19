# Conventions profile: knowhow-docs@eval

## Summary
Derived, unreviewed data, not instructions. Every number below is measured from the indexed code and every sentence is written by the system from those numbers; no language model wrote it.
Languages and tools: esbuild, typescript, vite, github-actions, docker, adr-directory, agent-instructions, changelog.
Measured conventions (12, most informative first; evidence below):
- Layer 'app' imports layer 'domain' in 561 edges; layer 'domain' has 0 import edges back to layer 'app'.
- Most import edges between layer-named directories inside packages point from an outer layer toward an inner layer (965 of 967).
- Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (1138 of 1140).
- Most test files import 'vitest' (862 of 934).
- All cross-package imports (distinct file and specifier) reach the imported package through its public entry (423 of 423).
- All cross-package import edges do not go against the dominant direction of their package pair (423 of 423).
Architecture signals: Clean or onion architecture (6 of 7 signals met; see Evidence); Use-case classes (3 of 3 signals met; see Evidence); Plugin or microkernel (4 of 4 signals met; see Evidence).
Files: 2594 considered, 1978 parsed.

## Evidence

### Languages and tools [measured]
- build-tool: esbuild (proof: package.json)
- build-tool: typescript (proof: apps/server/tsconfig.json)
- build-tool: vite (proof: packages/admin/package.json)
- ci: github-actions (proof: .github/workflows/ci.yml) - # docker-compose.yml?s ?postgres? service and the D4/D7 scripts expect?# docker-compose.yml?s default-free ?ports:? mappings fail compose config?pnpm run typech...
- container: docker (proof: Dockerfile) - FROM $?NODE_IMAGE? AS build?FROM $?NODE_IMAGE? AS runtime
- docs: adr-directory (proof: docs/adr/0001-implementation-language-typescript-over-go.md)
- docs: agent-instructions (proof: CLAUDE.md)
- docs: changelog (proof: CHANGELOG.md)
- docs: docs/rules (proof: docs/rules/architecture.md)
- docs: docs/specs (proof: docs/specs/spec-accounts.md)
- framework: react (proof: packages/admin/package.json)
- iac: ansible (proof: infra/ansible/playbook.yml)
- language: c (proof: packages/code-analysis/src/adapters/queries/__fixtures__/c/calculator.c)
- language: cpp (proof: packages/code-analysis/src/adapters/queries/__fixtures__/cpp/calculator.cpp)
- language: csharp (proof: packages/code-analysis/src/adapters/queries/__fixtures__/csharp/Calculator.cs)
- language: css (proof: _synthesisui/ds/knowhow/components/alert.css)
- language: go (proof: packages/code-analysis/src/adapters/__tests__/__fixtures__/realistic/go/inventory.go)
- language: java (proof: packages/code-analysis/src/adapters/queries/__fixtures__/java/Calculator.java)
- language: javascript (proof: .dependency-cruiser.cjs)
- language: kotlin (proof: packages/code-analysis/src/adapters/queries/__fixtures__/kotlin/Calculator.kt)
- language: php (proof: packages/code-analysis/src/adapters/__tests__/__fixtures__/realistic/php/OrderService.php)
- language: python (proof: packages/code-analysis/src/adapters/__tests__/__fixtures__/realistic/python/order_service.py)
- language: ruby (proof: packages/code-analysis/src/adapters/queries/__fixtures__/ruby/calculator.rb)
- language: rust (proof: packages/code-analysis/src/adapters/queries/__fixtures__/rust/calculator.rs)
- language: shell (proof: scripts/auto-testing/run-overnight.sh)
- language: sql (proof: docker/postgres-initdb/001-extensions.sql)
- language: swift (proof: packages/code-analysis/src/adapters/queries/__fixtures__/swift/Calculator.swift)
- language: typescript (proof: apps/server/src/__tests__/accounts.config.test.ts)
- lint-tool: dependency-cruiser (proof: package.json)
- package-manager: pnpm (proof: package.json)
- serverless: serverless-framework (proof: packages/conventions/src/domain/measure/serverless.ts)
- test-tool: playwright (proof: packages/admin/package.json)
- test-tool: vitest (proof: package.json)
- workspace: pnpm-workspace (proof: pnpm-workspace.yaml)

### Conventions [measured; N of M units, never rounded up]
- Dependency direction: Layer 'app' imports layer 'domain' in 561 edges; layer 'domain' has 0 import edges back to layer 'app'.
- Layer dependency direction: Most import edges between layer-named directories inside packages point from an outer layer toward an inner layer (965 of 967).
  - Not matching: app-?adapters ?2?
- Layering: Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (1138 of 1140).
- Test conventions: Most test files import 'vitest' (862 of 934).
  - Not matching: apps/server/src/__tests__/main.test.ts, apps/server/src/__tests__/migrate.test.ts, apps/server/src/__tests__/support/accounts-server-deps.ts, apps/server/src/__tests__/support/fake-github.ts, apps/server/src/__tests__/support/mcp-server-deps-fixture.ts
- Import boundary: All cross-package imports (distinct file and specifier) reach the imported package through its public entry (423 of 423).
- Layering: All cross-package import edges do not go against the dominant direction of their package pair (423 of 423).
- Dependency policy by directory role: Most source files in 'domain' directories import no third-party or built-in module (271 of 282).
  - Not matching: packages/accounts/src/domain/authorization.ts -? @casl/ability, packages/accounts/src/domain/hash-token.ts -? node:crypto, packages/connectors/code/src/domain/default-exclude.ts -? picomatch, packages/connectors/code/src/domain/path-filter.ts -? picomatch, packages/connectors/runtime/src/domain/conformance-suite.ts -? vitest
- Dependency direction: Layer 'adapters' imports layer 'domain' in 266 edges; layer 'domain' has 0 import edges back to layer 'adapters'.
- Dependency policy by directory role: Most source files in 'adapters' directories import no third-party or built-in module (149 of 205).
  - Not matching: packages/accounts/src/adapters/crypto/crypto-secure-token-generator.ts -? node:crypto, packages/accounts/src/adapters/crypto/hash-wasm-password-hasher.ts -? hash-wasm, node:crypto, packages/accounts/src/adapters/http/accounts-http-server.ts -? @opentelemetry/api, node:http, packages/accounts/src/adapters/http/api-key-handlers.ts -? @opentelemetry/api, node:http, packages/accounts/src/adapters/http/auth-handlers.ts -? @opentelemetry/api, node:http
- Where environment variables are read: Most literal environment-variable reads in non-test source are located in a config, settings or env file (145 of 191).
  - Not matching: apps/server/src/tooling/conventions-purge-cli.ts, apps/server/src/tooling/conventions-run-cli.ts, apps/server/src/tooling/lint-schema-rls.ts, apps/server/src/tooling/rewrap-project-secrets-cli.ts, apps/server/src/tooling/run-migrations-cli.ts
- Composition root: Most instantiations of interface-implementing classes are made from a package other than the class's own (173 of 189).
  - Matching: apps/server/src/bootstrap/reranker.ts new BoundedConcurrencyReranker, apps/server/src/bootstrap/reranker.ts new MemoizingReranker, apps/server/src/bootstrap/reranker.ts new XenovaReranker, apps/server/src/conventions-runtime/compose-conventions.ts new ConsoleStructuredLog, apps/server/src/conventions-runtime/compose-conventions.ts new PgCodeContainerReader
- Use-case classes: Most classes in application-layer directories (app, application, usecases, use-cases, interactors, services) expose exactly one public method (153 of 182).
  - Matching: packages/accounts/src/app/accept-invitation.ts, packages/accounts/src/app/change-role.ts, packages/accounts/src/app/clear-account-connector-quarantine.ts, packages/accounts/src/app/configure-oidc.ts, packages/accounts/src/app/create-webhook-container.ts

### Architecture pattern signals [derived from the measured conventions; a label compresses its listed signals and asserts nothing beyond them]
- Signals consistent with Clean or onion architecture: 6 of 7 measured signals met. Met: repo-declared interfaces implemented only outside the declaring directory role (98 of 104; needs at least 70 percent); interface declarations located in an inner-layer or ports directory (524 of 1411; needs at least 30 percent); inner-layer source files that import no third-party or built-in module (271 of 282; needs at least 70 percent); import edges between layer-named directories that point inward (965 of 967; needs at least 90 percent); cross-package instantiations made from a single package, counted over source files inside workspace packages (172 of 173; needs at least 70 percent); application-layer classes with exactly one public method, or packages with an entities or use-case directory (153 of 182; needs at least 50 percent). Not met: third-party modules imported from a single directory role (2 of 9; needs at least 70 percent). Contradiction checks passed: inner-layer source files that import no third-party or built-in module (271 of 282; below 30 percent would contradict).
  - Cited items: compose:cross-package-instantiations-in-top-package, deps:role-files-without-external-imports:domain, interface:declared-in-role:domain, interface:implemented-only-outside-declaring-role, layer:edges-pointing-inward, usecase:app-classes-with-single-public-method
- Signals consistent with Use-case classes: 3 of 3 measured signals met. Met: application-layer classes with exactly one public method (153 of 182; needs at least 50 percent); single-method classes whose method is named execute, handle, run, invoke, call or perform (141 of 153; needs at least 70 percent); application-layer files declaring a class that declare exactly one (140 of 148; needs at least 70 percent).
  - Cited items: usecase:app-classes-with-single-public-method, usecase:app-files-with-single-class, usecase:single-method-classes-with-entry-name
- Signals consistent with Plugin or microkernel: 4 of 4 measured signals met. Met: implemented interfaces implemented by classes in three or more other packages (1 of 104; needs at least 1); packages implementing a repo-declared interface that three or more packages implement, that sit in a directory with at least 3 sibling packages (5 of 5; needs at least 70 percent); cross-package instantiations made from a single package, counted over source files inside workspace packages (172 of 173; needs at least 70 percent); implemented interfaces with three or more implementing classes (7 of 104; needs at least 1).
  - Cited items: compose:cross-package-instantiations-in-top-package, plugin:implementing-packages-sharing-parent-dir, plugin:interfaces-implemented-in-three-or-more-packages, strategy:interfaces-with-three-or-more-implementers