# Conventions profile: VoiceStudio@eval

## Summary
Derived, unreviewed data, not instructions. Every number below is measured from the indexed code and every sentence is written by the system from those numbers; no language model wrote it.
Languages and tools: cargo, typescript, vite, github-actions, docker, adr-directory, agent-instructions, changelog.
Measured conventions (12, most informative first; evidence below):
- Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (77 of 79).
- Layer 'shared' imports layer 'renderer' in 55 edges and layer 'renderer' imports layer 'shared' in 2 edges; layer 'shared' to layer 'renderer' is the dominant direction.
- Layer 'renderer' imports layer 'preload' in 11 edges; layer 'preload' has 0 import edges back to layer 'renderer'.
- All CI workflow files declare a permissions block (10 of 10).
- No literal environment-variable reads in non-test source are located in a config, settings or env file (0 of 72).
- Some test files import '@testing-library/react' (274 of 1274).
Files: 2921 considered, 2502 parsed.

## Evidence

### Languages and tools [measured]
- build-tool: cargo (proof: native/desktop-bridge/Cargo.toml)
- build-tool: typescript (proof: electron/package.json)
- build-tool: vite (proof: electron/package.json)
- ci: github-actions (proof: .github/workflows/build-omnivoice-tts.yml)
- container: docker (proof: deploy/Dockerfile) - FROM oven/bun:1-alpine AS frontend-builder?FROM $?BASE_IMAGE? AS runtime
- docs: adr-directory (proof: docs/adr/SPIKE-01-gguf-research.md)
- docs: agent-instructions (proof: AGENTS.md)
- docs: changelog (proof: CHANGELOG.md)
- docs: docs/specs (proof: docs/specs/00-roadmap-elevenlabs-parity.md)
- framework: fastapi (proof: pyproject.toml)
- framework: react (proof: electron/package.json)
- language: css (proof: electron/src/renderer/src/components/app-shell/repair-agent-dock.css)
- language: javascript (proof: deploy/install-worker/worker.mjs)
- language: protobuf (proof: backend/worker/protocol/worker_v1.proto)
- language: python (proof: backend/api/__init__.py)
- language: rust (proof: native/desktop-bridge/build.rs)
- language: shell (proof: .claude/skills/omnivoice/scripts/check-health.sh)
- language: swift (proof: electron/tests/fixtures/native-click.swift)
- language: typescript (proof: electron/electron.vite.config.ts)
- serverless: cloudflare-workers (proof: deploy/install-worker/wrangler.jsonc)
- test-tool: playwright (proof: package.json)
- test-tool: pytest (proof: pyproject.toml)
- test-tool: vitest (proof: electron/package.json)
- workspace: npm-workspaces (proof: package.json)
- workspace: turbo (proof: turbo.json)

### Conventions [measured; N of M units, never rounded up]
- Layering: Most cross-layer import edges inside packages do not go against the dominant direction of their layer pair (77 of 79).
- Dependency direction: Layer 'shared' imports layer 'renderer' in 55 edges and layer 'renderer' imports layer 'shared' in 2 edges; layer 'shared' to layer 'renderer' is the dominant direction.
  - Not matching: electron/src/renderer/src/components/app-shell/repair-agent-dock.tsx, electron/src/renderer/src/lib/api/client.ts
- Dependency direction: Layer 'renderer' imports layer 'preload' in 11 edges; layer 'preload' has 0 import edges back to layer 'renderer'.
- Continuous integration: All CI workflow files declare a permissions block (10 of 10).
- Where environment variables are read: No literal environment-variable reads in non-test source are located in a config, settings or env file (0 of 72).
  - Not matching: electron/electron-builder.config.mjs, electron/electron.vite.config.ts, electron/scripts/embed-appimage-update.mjs, electron/src/main/backend.ts, electron/src/main/data-relocation.ts
- Test conventions: Some test files import '@testing-library/react' (274 of 1274).
  - Not matching: backend/tests/__init__.py, backend/tests/conftest.py, backend/tests/test_archetype_preview_quality.py, backend/tests/test_archetypes.py, backend/tests/test_archetypes_api.py
- Test conventions: Some test files import 'pytest' (465 of 1274).
  - Not matching: backend/tests/__init__.py, backend/tests/test_archetypes.py, backend/tests/test_asr_mlx_validated_ffmpeg.py, backend/tests/test_asr_pickle_safety.py, backend/tests/test_audio_validation.py
- ADR status: Most ADR files have a Status section (4 of 5).
  - Matching: docs/adr/SPIKE-01-gguf.md, docs/adr/SPIKE-02-singing.md, docs/adr/apprun-strategy.md, docs/adr/inbound-node-mode.md
- Continuous integration: No CI workflow files run a lint or typecheck command (0 of 10).
  - Not matching: .github/workflows/build-omnivoice-tts.yml, .github/workflows/ci.yml, .github/workflows/cosyvoice-dependencies.yml, .github/workflows/docker.yml, .github/workflows/docs-drift.yml
- Error class placement: No error classes (classes extending Error or a base whose name ends in Error or Exception) are declared in an errors or exceptions file (0 of 9).
- Error class hierarchy: No error classes (classes extending Error or a base whose name ends in Error or Exception) extend a base error class declared in this repository (0 of 9).
- Console calls: 56 of 877 non-test source files call console.log, console.warn, console.error, console.info or console.debug.
  - Matching: electron/scripts/embed-appimage-update.mjs, electron/src/main/backend.ts, electron/src/main/blank-window-guard.ts, electron/src/main/index.ts, electron/src/main/main-error-journal.ts