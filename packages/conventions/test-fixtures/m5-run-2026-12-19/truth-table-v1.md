# Pattern ground-truth table v1 (gate M5)

AGENT-DRAFTED, then OWNER-REVIEWED by the owner proxy (an agent with web research) 2026-12-19 (agent-assessed; owner may overrule). Written and hashed before any pipeline run. Six repositories, 14 patterns each; verdicts yes / partial / no / not applicable. The per-repo files begin below, unchanged.

# Ground truth: knowhow (architecture patterns)

OWNER-REVIEWED (owner proxy, agent, with web research) 2026-12-19; written before any run

Basis: tree, pnpm-workspace.yaml, docker-compose.yml, docs/rules/architecture.md, and spot reads of source. No pipeline output consulted.

| pattern | verdict | justification |
|---|---|---|
| layered | yes | Each package has domain/app/adapters, but dependencies run inward (domain <- app <- adapters), which is the hexagonal/onion rule rather than top-down layering; no presentation/business/data stack as such. |
| hexagonal (ports and adapters) | yes | docs/rules/architecture.md rules 2-5 mandate domain-owned ports and adapters wired at a composition root (apps/server/src/main.ts); e.g. packages/accounts/src/domain/invitation-repository.ts vs adapters/postgres/pg-invitation-repository.ts. |
| clean-onion | yes | domain -> app (use cases) -> adapters inward dependency rule is explicit and enforced, but there is no separate named entities/use-cases/interface-adapters/frameworks ring set; it is the hexagonal variant of it. |
| modular-monolith | yes | architecture.md "Bet": one deployable, one database, strict module boundaries with barrel-only exports; ~30 packages under packages/ wired by apps/server. |
| package-per-module | yes | pnpm-workspace.yaml globs apps/*, packages/*, packages/connectors/*; one package per bounded module (tenancy, indexing, search, accounts, connectors/slack ...), each with an index.ts barrel. |
| mvc | no | Backend modules are not model/view/controller; packages/admin and packages/wiki are SPAs/UIs over HTTP adapters, not an MVC framework structure. |
| plugin-microkernel | yes | packages/connectors/runtime defines the Connector SPI (src/domain/spi.ts) and sync kernel; slack, confluence, github, notion, code, webhook are plugin packages implementing it (docs/specs/spec-connectors.md calls it microkernel). |
| multi-deployable | no | apps/ has only apps/server; docker-compose.yml's server is the single app image (plus postgres and a caddy proxy as infrastructure). Extraction is designed for but not done. |
| serverless | no | No function-per-handler deployables or FaaS config; a long-running Node server in Docker. |
| vertical-slice | no | Code is organised by technical layer within each module (domain/app/adapters); app/ files are per-use-case but not feature folders spanning layers. |
| repository | yes | Domain-owned persistence interfaces with Postgres implementers, e.g. InvitationRepository / PgInvitationRepository (packages/accounts), plus session-store and many similar ports in packages/indexing and packages/tenancy. |
| strategy-adapter | yes | Several implementers of one interface: Connector (Slack, Confluence, GitHub, Notion), RawChatModel (BedrockChatModel, LmStudioChatModel, VertexChatModel in packages/llm-provider/src/chat-model), Embedder and Reranker adapters. |
| decorator-wrapper | yes | InstrumentedChatModel implements ChatModel wrapping a RawChatModel (llm-provider/src/chat-model/instrumented.ts); MemoizingReranker and BoundedConcurrencyReranker implement Reranker and wrap one (packages/reranking/src/adapters). |
| use-case-classes | yes | Single-method interactor classes in app/ with execute(): e.g. packages/accounts/src/app/change-role.ts (ChangeRole.execute), accept-invitation.ts, and Search in packages/search/src/app/search.ts; architecture rules name use cases as the module surface. |

## Review log (owner proxy 2026-12-19)
- layered: partial -> yes. Same shape (domain/app/adapters with enforced inward direction) is 'yes' in chaptered and quack; criterion = horizontal tiers with a stated and enforced dependency direction (Fowler PoEAA layering; Martin dependency rule). The inward direction does not make it 'not layered'. 
- clean-onion: partial -> yes. Martin 2012 (blog.cleancoder.com) requires only inward-pointing source dependencies with DIP at the boundaries; ring names are not required. Chaptered/quack are 'yes' on identical evidence.
- Other 12 verdicts re-read and confirmed (multi-deployable stays 'no': apps/ holds only server; knowhow-axi is a client CLI, not a service).


# juice-shop ground truth

OWNER-REVIEWED (owner proxy, agent, with web research) 2026-12-19; written before any run

Basis: repo tree, package.json, AGENTS.md, server.ts, routes/login.ts, models/product.ts. Backend is one Express+Sequelize app (server.ts, 787 lines, wires middleware and ~60 route factories from routes/); Angular SPA in frontend/. grep for `implements`/`abstract class` in routes, lib, models, data, server.ts finds none.

| pattern | verdict | justification |
|---|---|---|
| layered | partial | Loose tiers: routes/ (handlers), models/ (Sequelize), lib/ (utils), data/ (seed). AGENTS.md lists directories, not a layering rule. Route handlers (routes/login.ts) run raw SQL and call models directly, so there is no enforced service layer. |
| hexagonal | no | No ports or adapters. Domain code imports Sequelize/express directly (models/product.ts, routes/login.ts). |
| clean-onion | no | No domain core independent of frameworks; no dependency rule. Models extend Sequelize Model. |
| modular-monolith | no | One flat app; no bounded modules with enforced boundaries. Folders are by technical kind (routes/, models/, lib/). |
| package-per-module | no | Only two package.json: root and frontend/. No workspaces. |
| mvc | partial | models/ (Sequelize), views/ (.hbs/.pug), routes/ as controllers; AGENTS.md describes this layout. Server-rendered views are minor since Angular SPA is the main UI, so it is a clear but loose MVC. |
| plugin-microkernel | no | No plugin registry or extension SPI. config/*.yml themes are configuration, not plugins. |
| multi-deployable | no | Single deployable (Dockerfile, app.ts/server.ts) plus a frontend built and served by the same server. docker-compose.test.yml is test-only. |
| serverless | no | No function-per-handler deployment; Express app on a long-running Node process. Route factories in routes/ are not independently deployed. |
| vertical-slice | partial | Frontend frontend/src/app/<feature>/ (basket, login, payment, ...) is feature folders with component+spec, but shared Services/ (78 files) is horizontal. Backend is horizontal (routes/, models/). |
| repository | no | No repository interfaces or implementers; data access is via Sequelize models and raw queries in handlers. |
| strategy-adapter | no | No interface with several implementers in the backend (no `implements`). Frontend services are single concrete classes. |
| decorator-wrapper | no | No class that implements I and wraps an I. Express middleware chaining is not the class pattern. |
| use-case-classes | no | Handlers are closure factories (`export function login()` returning a handler), not single-method interactor classes in an application layer. |

## Review log (owner proxy 2026-12-19)
- mvc: yes -> partial. Strict rule: 'yes' only if a maintainer would call it the architecture. Views are 5 small hbs/pug templates; the Angular SPA is the main UI and handlers are closures, not controllers in a framework MVC. Models/routes/views exist, so deliberate-ish partial. Sources: Fowler GUI Architectures; Wikipedia MVC.
- Other 12 verdicts confirmed.


# Ground truth: seaworthy (OWNER-REVIEWED (owner proxy, agent, with web research) 2026-12-19; written before any run)

Basis: AGENTS.md/CLAUDE.md, docs/rules/architecture.md, tree, packages/core/src/{checks,registry,providers,runner}, packages/auto-publish/src/types.ts, server/src/{db,routes,auto-publish}. pnpm workspace (apps/*, packages/*, server): apps/site (Next.js), packages/{core,cli,vscode,auto-publish}, server (Express-style license/Paddle service), infra/media-worker (Cloudflare worker).

| pattern | verdict | justification |
|---|---|---|
| layered | partial | core is organised by role dirs (types, registry, runner, providers, reporting, cache) and AGENTS.md forbids business logic in cli/ and vscode/ (thin surfaces over core), but there is no enforced presentation/domain/data layering inside core or server. |
| hexagonal (ports and adapters) | partial | auto-publish deliberately defines ports (StoragePort, TopicSource in packages/auto-publish/src/types.ts) implemented by server/src/auto-publish/{storage-port,topic-source}.ts, and core has an LLMProvider port with provider adapters; not applied across the repo (server/src/db uses free functions). |
| clean-onion | no | No domain/application/infrastructure rings or inward-only dependency rule; the stated rules are about check registration and tier gating, not onion layering. |
| modular-monolith | no | Not a single deployable with enforced module boundaries; the repo is several separately built/deployed artifacts (CLI, VS Code extension, server, site, worker). |
| package-per-module | yes | AGENTS.md documents the pnpm monorepo: packages/core, cli, vscode, auto-publish each a package, plus server and apps/site as workspace members; auto-publish is intentionally decoupled from core. |
| mvc | no | apps/site uses Next.js app-router pages/route handlers and server/src/routes are handlers; no model/view/controller separation is claimed or structured. |
| plugin-microkernel | yes | Core kernel (registry + ScanRunner) with each check one file under packages/core/src/checks/<category>/ self-registering via registry.register and imported only in registry/index.ts (docs/rules/architecture.md "Checks"); rules/*.yaml loaded as data as well. |
| multi-deployable | yes | Independently deployable units: npx CLI (packages/cli), VS Code extension (packages/vscode), license server with its own Dockerfile (server/), Next.js site with its own Dockerfile (apps/site), Cloudflare worker (infra/media-worker/wrangler.jsonc). |
| serverless | partial | infra/media-worker is a single Cloudflare Worker (wrangler.jsonc); nothing else is function-per-handler, so only a minor part of the system. |
| vertical-slice | no | Source is grouped by technical role (checks by category, providers, cache, runner) and server by db/routes/email; not feature folders owning their full stack. |
| repository | partial | server/src/db/license-store.ts (findById, findByKey, insert, updateTier...) and license-delivery-store.ts encapsulate persistence, and auto-publish StoragePort is a real repository interface; but the stores are module-level function sets, not an interface plus implementers. |
| strategy-adapter | yes | LLMProvider interface (packages/core/src/providers/llm-provider.ts) has interchangeable AnthropicProvider, OpenAIProvider, MockLLMProvider; AGENTS.md "LLM Integration" states providers are abstracted behind a thin interface. |
| decorator-wrapper | yes | RateLimitedProvider, CircuitBreakerProvider and BudgetedProvider each implement LLMProvider and wrap another LLMProvider (providers/{llm-provider,circuit-breaker,budgeted-provider}.ts); docs/rules/architecture.md "LLM Access" describes the wrapper chain. |
| use-case-classes | no | No application layer of single-method interactor classes; logic is in free functions (server/src/routes, db stores) and the ScanRunner class. |

## Review log (owner proxy 2026-12-19)
- No verdict changed. Checked cross-repo consistency: repository 'partial' rests on a real StoragePort plus function-module stores; serverless 'partial' kept for one deliberate Cloudflare Worker (deliberate partial use), the only repo with any FaaS-style unit.


# chaptered ground truth

OWNER-REVIEWED (owner proxy, agent, with web research) 2026-12-19; written before any run

Repo: /home/andy/projects/chaptered. A Next.js 15 app (single package) with `worker/` (pg-boss), `services/collab-server`, `collab-materializer`, `collab-shared` (TS) and Go services `canary`, `moderation`, `status`, `billing-reconciliation`. AGENTS.md and docs/rules/architecture.md state a layered, inward-pointing architecture over repository interfaces.

| pattern | verdict | justification |
|---|---|---|
| layered | yes | AGENTS.md "Layer Rules" and docs/rules/architecture.md define Presentation -> Application -> Domain with Infrastructure; code is split as src/presentation, src/application, src/domain, src/infrastructure. |
| hexagonal (ports and adapters) | yes | Domain-owned ports in src/domain/interfaces/I*.ts (about 100) are implemented by src/infrastructure/repositories/* and email/storage adapters; Supabase is confined to infrastructure and wired through src/infrastructure/repositoryProvider*. The driving side is Next pages and hooks rather than explicit inbound ports. |
| clean-onion | yes | Concentric rule stated in docs/rules/architecture.md: domain has zero imports except Zod, entities in src/domain/entities, rules in src/domain/rules, dependencies point inward. Application is hooks rather than interactors, but the dependency rule is enforced. |
| modular-monolith | partial | The Next app is a single deployable with feature folders (src/application/features/*, src/presentation/features/*) but no enforced module boundaries or per-module data ownership; the app sits beside several satellite services, so it is not purely a monolith. |
| package-per-module | no | The root is one package.json. Only services/collab-server, collab-materializer and collab-shared are separate npm packages, and those are deployable services, not modules of the app. |
| mvc | no | Not the architecture. App Router pages and React components with hooks and stores (Zustand/TanStack Query) are not controller/model/view; src/app/api route handlers are thin handlers, not MVC controllers. |
| plugin-microkernel | partial | src/infrastructure/importAdapters/registry.ts is a runtime registry of IImportAdapter plugins (slug -> adapter, registerAdapters.ts, ScrivenerImportAdapter); it is the only plugin point and is small, with no core/plugin framework otherwise. |
| multi-deployable | yes | deploy/docker-compose.yml runs web, nginx, languagetool, pushgateway, canary, collab, grafana-agent; a separate pg-boss worker/ is built from tsconfig.worker.json, and services/ holds independently built Go services (canary, moderation, status, billing-reconciliation) with their own Dockerfiles and CI workflows. |
| serverless | no | Self-hosted Docker on Hetzner (docs/operations/hosting-environment.md); src/app/api route handlers are inside a long-running Next server, not function-per-handler deployables. |
| vertical-slice | partial | Feature folders exist in src/application/features/* and src/presentation/features/* (characters, planning, publishing, canvas...), but each slice is split per layer and the domain/infrastructure are horizontal, so it is layers with feature subfolders, not vertical slices. |
| repository | yes | Core pattern: src/domain/interfaces/I*Repository.ts (ICharacterRepository, IProjectRepository, ...) with concrete classes in src/infrastructure/repositories (CharacterRepository, SupabaseCommentRepository, ...) consumed only via repositoryProvider. |
| strategy-adapter | yes | Several implementers of one interface: IEmailSender -> ResendEmailSender, ConsoleEmailSender, InbucketEmailSender (src/infrastructure/email/emailSenderProvider.ts selects); IObjectStorageRepository -> HetznerObjectStorageRepository, SupabaseObjectStorageRepository; IMetricsService -> PrometheusMetricsService, NullMetricsService. |
| decorator-wrapper | no | A grep of src/infrastructure for classes that implement an interface and take that same interface in the constructor found none; the nearest hits (NullMetricsService, providers) are alternates or factories, not wrappers. Not exhaustively verified. |
| use-case-classes | no | The application layer is custom hooks (src/application/features/*/use*.ts) and job functions (src/application/jobs/*.ts), not single-method interactor classes. AGENTS.md says "Application -> custom hooks only". |

## Review log (owner proxy 2026-12-19)
- No verdict changed. modular-monolith 'partial' kept (deliberate feature folders, ESLint no-restricted-imports present, but no per-module data ownership). decorator-wrapper 'no' re-grepped (constructor-injected I* in infrastructure are collaborators, not same-interface wrappers: backupStorageRepository, storyDescriptionService); still not exhaustively verified over 139 implementers.


# Ground truth: quack (/home/andy/projects/quack)
OWNER-REVIEWED (owner proxy, agent, with web research) 2026-12-19; written before any run

Repo shape: polyglot pipeline monorepo, not one app. Components signal/ (Go + Python workers), scribe/ (Python, layered), forge/ (Python), schedule/ (Go), publish/ (Go), dashboard/ (React/Vite), quack/ (TS pnpm/Turborepo SaaS: apps/web, packages/{core,ai,i18n,ui}). Per-component AGENTS.md; shared Postgres is the only cross-process state (AGENTS.md).

| pattern | verdict | justification |
|---|---|---|
| layered | yes | quack/docs/rules/architecture.md mandates Interface -> Application -> Domain <- Infrastructure layers; scribe/{domain,application,infrastructure,composition}; signal/internal/{api,store,ingestion}. |
| hexagonal (ports and adapters) | yes | scribe/application/ports.py (Protocols: StoryRepository, FrontierExtractor...) implemented in scribe/infrastructure/*; quack/packages/core/src/application/ports/I*Repository.ts with Postgres* adapters. |
| clean-onion | yes | Domain-inward dependency law is explicit and normative (quack/docs/rules/architecture.md, scribe/ARCHITECTURE.md); domain/ has no external imports; composition roots at quack/packages/core/src/composition-root/container.ts and scribe/composition/container.py. Applies to quack/ and scribe/, not the Go/forge parts. |
| modular-monolith | no | Components are separate processes, not modules inside one deployable; only the quack/ TS app is a (tiny) single-app monolith. Multi-deployable fits better. |
| package-per-module | partial | quack/pnpm-workspace.yaml with packages/{core,ai,i18n,ui} and apps/web; Go modules per component (signal/go.mod, schedule/go.mod, publish/go.mod). Packages are layers/libs, not one per bounded module; ai/ is a placeholder. |
| mvc | no | No MVC framework structure; Next.js app router pages and a React dashboard are view code, signal/internal/api/handlers.go is a plain HTTP handler layer. |
| plugin-microkernel | partial | publish/internal/uploader: Uploader interface + registry.go constructing per-platform strategies (youtube, dryrun) behind a registry, a small plugin-like seam; no kernel/plugin loading overall. |
| multi-deployable | yes | docker-compose.pipeline.yml plus per-component Dockerfiles/composes: signal api and per-source workers (signal/cmd/*), scribe, forge, schedule/cmd/scheduler, publish/cmd/publisher, dashboard; communicating via shared Postgres (AGENTS.md). |
| serverless | no | No function-per-handler deployment; long-running workers and servers in containers. |
| vertical-slice | partial | signal/internal/ingestion/{hn,reddit,rss,youtube} each hold fetcher+worker per source, and quack/packages/ui is grouped by feature (auth, landing, feed). Otherwise layered, not feature-sliced. |
| repository | yes | quack/packages/core IWaitlistRepository/ISampleRepository with PostgresWaitlistRepository/PostgresSampleRepository; scribe StoryRepository/ScriptRepository Protocols; signal/internal/store; publish/internal/store. |
| strategy-adapter | yes | Several implementers of FrontierExtractor in scribe/infrastructure (AnthropicExtractorClient, GeminiExtractorClient) selectable by config; publish Uploader strategy (youtube, dryrun) per docs/design.md. |
| decorator-wrapper | yes | scribe/infrastructure/llm_client.py ResilientExtractor and fallback_extractor.py FallbackExtractor each implement FrontierExtractor and wrap FrontierExtractor(s). |
| use-case-classes | yes | quack/docs/rules: one class per use case with single execute(); JoinWaitlistUseCase, CreateSampleUseCase; scribe/application/process_story.py ProcessStoryUseCase.execute. |

## Review log (owner proxy 2026-12-19)
- No verdict changed; consistent with chaptered (layered/hexagonal/clean-onion yes on the same evidence).


# VoiceStudio ground truth

OWNER-REVIEWED (owner proxy, agent, with web research) 2026-12-19; written before any run

Repo facts: Python FastAPI backend (`backend/api/routers/*` -> `backend/services/*` -> `backend/core/*`, `backend/engines/*`), Electron/React renderer (`electron/src/{main,preload,renderer,shared}`), Rust helper (`native/desktop-bridge`), remote GPU worker (`backend/worker/*`). CLAUDE.md states no architecture ("Architecture not yet mapped").

| pattern | verdict | justification |
|---|---|---|
| layered | partial | Informal router -> service -> core/db layering (`backend/api/routers/*.py`, `backend/services/*.py`, `backend/core/*.py`), but services and routers reach each other and core freely; no enforced layer rule. |
| hexagonal (ports and adapters) | partial | Engine side has real ports: `TTSBackend` ABC (`backend/services/tts_backend.py:206`), `ASRBackend` (`asr_backend.py:408`), `LLMBackend` (`llm_backend.py:86`), worker `ArtifactTransport` Protocol (`backend/worker/transport/client.py:128`) with adapters under `backend/engines/*`. No domain core isolated from frameworks; routers/services import infrastructure directly. |
| clean-onion | no | No domain/entities layer with inward-only dependencies; services mix I/O, DB and ML calls (e.g. `backend/services/dub_pipeline.py`). |
| modular-monolith | no | One FastAPI process with feature-grouped routers and separate engine/worker packages, but modules are not boundary-enforced; services share a flat namespace. |
| package-per-module | no | Backend is a single Python package (`pyproject.toml`); only workspace is `electron` (`package.json` workspaces). Engine dirs are not independently packaged. |
| mvc | no | JSON API plus SPA; routers are not controllers over view templates. Renderer is feature-folder React, not MVC. |
| plugin-microkernel | yes | Engine registry in `backend/services/tts_backend.py` (lazy `(module_path, class)` registration), `TTSPlugin` SDK with `register_plugin` and `backend/plugins/` drop-in directory (`services/plugin_sdk.py`), subprocess engine sidecars `backend/engines/*`. |
| multi-deployable | yes | Electron desktop app, FastAPI backend, remote GPU worker (`backend/worker/`, `omnivoice-worker-gpu`/`-rocm` in `deploy/docker-compose.yml`), per-engine sidecar processes (`backend/engines/*/main.py`), Rust `native/desktop-bridge`. |
| serverless | no | No function-per-handler deployment; no lambda/cloud-function config. |
| vertical-slice | partial | Renderer is feature folders (`electron/src/renderer/src/features/{dub,clone,design,longform,...}`); backend is horizontal (routers/services/core), though router and service names align per feature. |
| repository | no | No repository interface with implementers; persistence is direct SQLite/SQLAlchemy via `backend/core/db.py` and `job_store.py`/`settings_store.py`. |
| strategy-adapter | yes | Many implementers of one interface: `TTSBackend` (OmniVoice, VoxCPM2, CosyVoice, Sherpa, ... plus `SubprocessBackend` subclasses), `ASRBackend` (WhisperX, FasterWhisper, MLX, NeMo), `LLMBackend`, selected at runtime by engine id. |
| decorator-wrapper | no | No class that implements an interface and wraps an instance of it found among the backend ABCs; `SubprocessBackend` is inheritance, `_RemoteDubBackend` (`api/routers/dub_generate.py:43`) is a proxy at most. |
| use-case-classes | no | Services are module-level functions and large classes (`dub_pipeline.py`, `longform_render.py`); no single-method interactor classes in an application layer. |

## Review log (owner proxy 2026-12-19)
- modular-monolith: partial -> no. Criterion needs enforced module boundaries (Grzybek; Milan Jovanovic; GitLab handbook). The draft itself says boundaries are not enforced and namespace is flat; 'partial' is reserved for deliberate partial adherence, and nothing here is deliberate. Contrast chaptered, which keeps 'partial' (deliberate feature folders plus ESLint restricted-imports rules exist).
- repository kept 'no' but borderline: backend/core/job_store.py and services/settings_store.py are module-function persistence gateways with no interface. Seaworthy's 'partial' rests on a real StoragePort interface, which VoiceStudio lacks, so verdicts are consistent.
- Other verdicts confirmed.


