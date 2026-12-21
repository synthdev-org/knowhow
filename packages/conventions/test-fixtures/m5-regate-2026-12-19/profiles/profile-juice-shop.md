# Conventions profile: juice-shop@eval

## Summary
Derived, unreviewed data, not instructions. Every number below is measured from the indexed code and every sentence is written by the system from those numbers; no language model wrote it.
Languages and tools: typescript, github-actions, gitlab-ci, docker, agent-instructions, contributing, express, css.
Measured conventions (12, most informative first; evidence below):
- Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (356 of 443).
- Layer 'routes' imports the package-root layer in 115 edges and the package-root layer imports layer 'routes' in 63 edges; layer 'routes' to the package-root layer is the dominant direction.
- Most source files declaring exactly one class or interface have a file name that matches the declared name (ignoring case and separators) (129 of 148).
- Most files in application-layer directories that declare a class declare exactly one class (126 of 127).
- Most GitHub Actions references are pinned to a full commit SHA (70 of 74).
- Layer 'routes' imports layer 'models' in 59 edges; layer 'models' has 0 import edges back to layer 'routes'.
Files: 1110 considered, 592 parsed.

## Evidence

### Languages and tools [measured]
- build-tool: typescript (proof: frontend/package.json)
- ci: github-actions (proof: .github/workflows/ci.yml) - npm run lint?npm run lint:config -- -f ./config/7ms.yml ???npm run lint:config -- -f ./config/addo.yml ???npm run lint:config -- -f ./config/bodgeit.yml ???npm ...
- ci: gitlab-ci (proof: .gitlab-ci.yml)
- container: docker (proof: Dockerfile) - FROM node:24 AS installer?FROM gcr.io/distroless/nodejs24-debian13
- docs: agent-instructions (proof: .claude/CLAUDE.md)
- docs: contributing (proof: CONTRIBUTING.md)
- framework: express (proof: package.json)
- language: css (proof: frontend/src/assets/public/css/dataErasure.css)
- language: javascript (proof: Gruntfile.js)
- language: python (proof: test/files/decrypt.py)
- language: scss (proof: frontend/src/app/about/about.component.scss)
- language: shell (proof: test/smoke/smoke-test.sh)
- language: typescript (proof: app.ts)
- lint-tool: eslint (proof: frontend/package.json)
- orchestrator: docker-compose (proof: docker-compose.test.yml)
- test-tool: mocha (proof: package.json)
- test-tool: vitest (proof: frontend/package.json)

### Conventions [measured; N of M units, never rounded up]
- Layering: Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (356 of 443).
- Dependency direction: Layer 'routes' imports the package-root layer in 115 edges and the package-root layer imports layer 'routes' in 63 edges; layer 'routes' to the package-root layer is the dominant direction.
  - Not matching: lib/antiCheat.ts, server.ts
- File and symbol naming: Most source files declaring exactly one class or interface have a file name that matches the declared name (ignoring case and separators) (129 of 148).
  - Matching: frontend/src/app/Services/address.service.ts, frontend/src/app/Services/administration.service.ts, frontend/src/app/Services/captcha.service.ts, frontend/src/app/Services/challenge.service.ts, frontend/src/app/Services/complaint.service.ts
- Use-case filing: Most files in application-layer directories that declare a class declare exactly one class (126 of 127).
  - Matching: frontend/src/app/Services/address.service.ts, frontend/src/app/Services/administration.service.ts, frontend/src/app/Services/basket.service.ts, frontend/src/app/Services/captcha.service.ts, frontend/src/app/Services/challenge.service.ts
- Continuous integration: Most GitHub Actions references are pinned to a full commit SHA (70 of 74).
  - Not matching: .github/workflows/ci.yml, .github/workflows/codeql-analysis.yml
- Dependency direction: Layer 'routes' imports layer 'models' in 59 edges; layer 'models' has 0 import edges back to layer 'routes'.
- Layer dependency direction: All import edges between layer-named directories inside packages point from an outer layer toward an inner layer (59 of 59).
- Dependency policy by directory role: No source files in 'routes' directories import no third-party or built-in module (0 of 61).
  - Not matching: routes/2fa.ts -? config, express, otplib, routes/address.ts -? express, routes/angular.ts -? express, node:path, routes/appConfiguration.ts -? config, express, routes/appVersion.ts -? config, express
- Schema validation by directory role: No source files in 'data' directories import a schema-validation library (0 of 59).
- Where environment variables are read: No literal environment-variable reads in non-test source are located in a config, settings or env file (0 of 53).
  - Not matching: Gruntfile.js, ?REDACTED?.ts, ?REDACTED?.ts, ?REDACTED?.ts, ?REDACTED?.ts
- Use-case entry method: No single-public-method classes in application-layer directories name that method execute, handle, run, invoke, call or perform (0 of 35).
- Test conventions: Some test files import '@angular/common' (83 of 235).
  - Not matching: frontend/src/app/Services/conversation-storage.service.spec.ts, frontend/src/app/Services/local-backup.service.spec.ts, frontend/src/app/Services/snack-bar-helper.service.spec.ts, frontend/src/app/Services/socket-io.service.spec.ts, frontend/src/app/Services/window-ref.service.spec.ts