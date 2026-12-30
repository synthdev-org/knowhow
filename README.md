# knowhow

A knowledge base that indexes content from multiple sources (Confluence, Slack, GitHub, local
git repos, webhooks) and exposes it to LLM agents over MCP. See `CLAUDE.md` and
`docs/documentation_index.md` for the full architecture and spec set.

## Quickstart

1. **Try the demo image** (Docker only; DEMO, not for production). It is built locally, no published image exists:

   ```
   just demo        # indexes the current git work tree; DEMO_REPO=/path to change
   ```

   The log prints an admin password and an MCP API key. The MCP endpoint is `http://localhost:3660/mcp`.
   Details and limits: [Try it in minutes (demo)](#try-it-in-minutes-demo).

2. **Connect your coding agent.** Put the printed key in the environment *before* the agent starts
   (the agent config stores only a `KNOWHOW_API_KEY` reference, never the key), then run `knowhow-axi`:

   ```
   export KNOWHOW_API_KEY=<key from the demo log>
   knowhow-axi install claude-code --mcp-url http://localhost:3660/mcp --skills-url http://localhost:3660
   knowhow-axi install all --mcp-url http://localhost:3660/mcp   # every agent found: claude-code, cursor, codex, opencode
   knowhow-axi status all                                        # check; `uninstall <agent>` reverts
   ```

   `claude-code` also gets the skill and fail-open SessionStart and UserPromptSubmit hooks (opt-in `--save-nudge` adds a Stop hook); codex gets the same two hooks plus an `AGENTS.md` block, cursor a `sessionStart` hook, opencode an `AGENTS.md` block (all with the MCP entry; `setup --write AGENTS.md` or `.cursor/rules/knowhow.mdc` does a project). Guide: `docs/tenant-guides/agent-install.md`. **Unverified:** no live agent session
   has been run against these installs, and the `knowhow-axi` binary is not published; build it with
   `pnpm --filter knowhow-axi build:binary` or run it from the workspace.

3. **Production:** see [Installing and first run](#installing-and-first-run) (Ansible, `docs/ops/hosting.md`).
   The server's skills listener can also serve `/install.sh`, which fetches a checksum-verified binary from
   your release host (`SKILLS_AXI_BASE_URL`); no release host or release has been published yet.

## Local dev

```
just dev
```

Builds and runs `apps/server` + Postgres via Docker Compose, with env pulled from Doppler
(`doppler login` once per machine — no `.env` files in this repo). The `dev` compose profile
also starts a local Caddy proxy that unifies every HTTP surface at `http://localhost:3660`:

| Path | Surface |
|---|---|
| `/mcp` | `mcp-server/` (MCP tools) |
| `/wiki` | `wiki/` |
| `/api/accounts` | `accounts/` management API |
| `/admin` | `packages/admin` SPA |
| `/webhooks` | `connectors/webhook/` receiver |
| `/skills/knowhow/SKILL.md` | agent skill download (`/` redirects to `/admin/`) |

## Try it in minutes (demo)

DEMO ONLY, not for production. One container runs Postgres, the server and a same-origin proxy, and
indexes your repo. Needs Docker; no Doppler, no external service.

```
just demo                      # builds both images, indexes the current directory (DEMO_REPO=/path to change)
```

The log prints the admin password, an MCP API key and a `claude mcp add` line once the server is
ready. Open `http://localhost:3660/admin`. The repo is mounted read-only at `/repo` and must be a git
work tree with a branch checked out. Data lives in the `knowhow-demo-data` Docker volume; remove it to start over.

- Embeddings run locally (the model is baked into the image). Enrichment (LLM) is **off**; to use one, set
  `LLM_PROVIDER`, `LLM_BASE_URL`, `LLM_MODEL` and `ENRICHMENT_ENABLED=true` in your shell before `just demo`.
- The port is published on `127.0.0.1` only. `DEMO_BIND_HOST` refuses a non-loopback host unless
  `DEMO_ALLOW_NON_LOOPBACK=1`. Resources are capped at 4 CPUs and 16 GB.
- `docker/demo/smoke.sh` runs a fixture repo through the image and searches it over MCP.

## Installing and first run

Install with Ansible (`infra/ansible/`, see `docs/ops/hosting.md`); that is the supported path. Then:

1. **Claim the install at once.** Open `/admin` on the new install. The first person to sign up
   there becomes its admin, and every later sign-up is refused, so do this right after the
   install, before you open it to others.
2. Compose without Ansible needs a same-origin proxy in front, as in `docker/dev-proxy/Caddyfile`
   (it serves `/admin`, `/api/accounts` and the other surfaces from one origin). The app has no
   proxy of its own.

## Agent skill

A ready-made [Claude Code skill](apps/server/public/skills/knowhow/SKILL.md) teaches an
agent when to search knowhow and how to use its refs (`doc:`, `chunk:`, `entity:`), fact context
and follow-up tools. It complements the MCP server (or the `knowhow-axi` CLI), which it needs
in order to do anything. Install it with either:

```
# from this repo
cp -r apps/server/public/skills/knowhow ~/.claude/skills/

# from a running server (this is how self-hosted customers get it)
mkdir -p ~/.claude/skills/knowhow
curl -o ~/.claude/skills/knowhow/SKILL.md http://localhost:3660/skills/knowhow/SKILL.md
```

Use `.claude/skills/` inside a project instead of `~/.claude/skills/` to scope it to that repo.
The file is served by `apps/server`, so every image ships the copy that matches its server
version. That file is the only copy; edit it there.

## SDKs and framework integrations

Typed clients for calling a server from code: `packages/client` (TypeScript, `@knowhow/client`) and
`packages/client-py` (Python, `knowhow-client`), both MIT, over the existing MCP endpoint. Adapters
for LangGraph, CrewAI, the OpenAI Agents SDK, LlamaIndex and n8n live in `packages/integrations/`.
None is published yet, and they were tested against local fakes only, not a real deployment or a
model. See [docs/tenant-guides/sdks.md](docs/tenant-guides/sdks.md).

## Retrieval benchmark

`just bench` runs a reproducible retrieval benchmark: a dataset adapter supplies documents and queries, the runner
ingests the documents through the real `DocumentIngest` path into a throwaway tenant, runs `knowhow_search` for every
query, and writes recall@k, MRR, nDCG@k, p50/p95 latency and response tokens to a JSON file. The code is in
`tools/bench/`.

```
just bench                                      # golden-set adapter, seed 1, k = 1,5,10, writes reports/bench.json
just bench --adapter longmemeval --data /path/to/longmemeval_oracle.json --limit-questions 20 --seed 7
```

Flags: `--adapter golden-set|longmemeval`, `--data <file>`, `--seed <n>`, `--k 1,5,10` (each 1..50), `--limit-questions <n>`
(default 50), `--max-docs <n>` (default 2000; the run fails rather than truncating), `--json <path>`, `--rerank`
(off by default).

- **Cleanup.** The run provisions a throwaway tenant and ingests into `POSTGRES_DB`, and nothing removes it: no
  tenancy or indexing purge port exists. Reset the test database afterwards (recreate `knowhow_test`, re-run migrations);
  the run prints this note at the end.
- **Determinism.** The seed fixes the question subsample and the document order. Latency varies by host, and token counts vary slightly between runs because chunk ids in the response are random UUIDs;
  the JSON records the embedder model, git sha and Node version. The run uses no LLM (chunks embed raw content, no
  HyDE), so it measures the embedding, retrieval and ranking path only.
- **Granularity.** Hits are scored at document level (one entry per document, its best-ranked chunk). Response tokens
  are counted with the local Xenova tokenizer on the JSON-serialized `knowhow_search` response; this approximates, and is
  not, any LLM's token count.
- **Golden-set adapter.** The repo's own `tools/fixtures/golden-set-corpus.json` and `golden-set-queries.json`;
  unanswerable queries are skipped and counted.
- **LongMemEval adapter.** [LongMemEval](https://github.com/xiaowu0162/LongMemEval) is MIT-licensed. Download a file
  yourself from <https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned> (`longmemeval_oracle.json` is the
  smallest; the M file is about 2.7 GB); the adapter never downloads. One document per haystack session, relevant =
  `answer_session_ids`, abstention (`_abs`) questions skipped and counted. The sampled questions' sessions are pooled into
  one corpus, and recall is session-level, so the numbers are not comparable with the paper's turn-level metrics.
- **QA benchmark.** `pnpm bench:qa` runs LongMemEval end to end (strict-scope per-question haystack, answer and judge by an
  OpenAI-compatible model); results are recorded under `tools/bench/results/`, the first being a 20-question pilot
  (2026-12-28), a pilot and not a quotable score.
- **Resource caps.** `just bench` runs against `knowhow_test` (the runner refuses any other database), under
  `timeout 3600` and `NODE_OPTIONS=--max-old-space-size=4096`. The compose Postgres container's own CPU and memory limits
  come from `docker-compose.yml`. The first run downloads the local ONNX embedder (and the reranker with `--rerank`) from
  the Hugging Face hub unless the cache is warm. Embedding a large haystack on CPU is slow: start with
  `--limit-questions 5`.

## Dogfooding: indexing your own local projects

You can point knowhow's `code/` connector at local git repositories and query them from an
MCP client (Claude Code, `knowhow-axi`, etc.). Rough steps:

1. **Start the stack** — `just dev`.

2. **Claim the install (creates its organisation and admin):** the first registration on an
   unclaimed install makes that account the admin, and every later registration is refused with
   `409 install_claimed`, so claim it right after installing. The request needs the CSRF token
   from `GET /csrf`, sent as both a cookie and a header:
   ```
   CSRF=$(curl -s http://localhost:3660/api/accounts/csrf | sed -E 's/.*"csrfToken":"([^"]+)".*/\1/')
   curl -i -c cookies.txt -X POST http://localhost:3660/api/accounts/register \
     -H 'Content-Type: application/json' -H "x-csrf-token: $CSRF" -H "Cookie: knowhow_csrf=$CSRF" \
     -d '{"companyKey":"me","companyName":"My Projects","adminEmail":"you@example.com","adminPassword":"<pick one>"}'
   ```
   Save the returned `tenantId`.

3. **Mount your repo(s) into the `server` container and configure the `code` connector.**
   `docker-compose.yml`'s `server` service has no `volumes:` entry by default — add a
   read-only bind mount, e.g. `- ${HOME}/projects:/local-projects:ro`. Then set two Doppler
   `dev`-config secrets (`docker-compose.yml` already passes both through to the container):
   - `CONNECTORS_CODE_ENABLED=true`
   - `CONNECTORS_CODE_INSTANCES`, a JSON array, one entry per instance, containers per repo:
     ```json
     [{
       "source": "code", "key": "local", "tenant_id": "<tenantId from step 2>",
       "defaults": { "trust_tier": 2, "sensitivity": "internal" },
       "containers": [{
         "key": "my-repo", "scopes": ["my-repo"],
         "repo": "my-repo", "repo_path": "/local-projects/my-repo", "branch": "main"
       }]
     }]
     ```
   Restart (`just dev`) — the connector's scheduler picks up new containers on its next tick
   and indexes them via the real `git` binary (local CPU embeddings, no cloning).

   **Known gap:** the connector has no include/exclude/path-filtering knob — it walks every
   file `git ls-tree -r` returns for the container's branch, whatever the content type. It
   does skip a curated set of low-value *data* files automatically
   (`packages/connectors/code/src/domain/data-file-filter.ts`): `.csv`/`.tsv`/`.json`/
   `.jsonl`/`.ndjson`/`.yaml`/`.yml`/`.xml`/`.sql`/`.parquet`/`.avro`/`.orc` files over 512KB
   (small ones are usually curated reference data — a glossary, an error-code mapping — large
   ones are usually generated dumps/exports/fixtures), plus lockfiles
   (`package-lock.json`/`yarn.lock`/`pnpm-lock.yaml`/`composer.lock`/etc.) at any size. Large
   *source* files (a big generated bundle, a huge hand-authored test) are NOT covered by this
   — there's still no size/type filter for those, and no config-only way to add one today; the
   practical workaround remains pointing `repo_path` at a local sparse-checkout or filtered
   mirror containing only the paths worth indexing, rather than the full working tree.

4. **Issue an MCP API key** (needs the session cookie from step 2):
   ```
   curl -b cookies.txt -X POST http://localhost:3660/api/accounts/api-keys \
     -H 'Content-Type: application/json' \
     -d '{"accessLevel":"internal","subject":"my-laptop"}'
   ```
   The response's `token` is shown once — save it.

5. **Point an MCP client at it.** For Claude Code:
   ```
   claude mcp add --transport http knowhow http://localhost:3660/mcp \
     --header "Authorization: Bearer <token from step 4>"
   ```
   (verify flag names with `claude mcp add --help` — they may drift between CLI versions).
   Alternatively, `packages/knowhow-axi` ships a `knowhow-axi search|fetch|related` CLI that
   reads `KNOWHOW_MCP_URL`/`KNOWHOW_API_KEY` env vars instead of an MCP client.

**Other known gap:** the human-facing wiki UI (`/wiki`) has no admin UI/CLI path to provision
`wiki_ingress` access for a real tenant yet — it's reachable only inside the M3 E2E test
fixture. Use the MCP tools / `knowhow-axi` CLI to query your indexed content instead.

## Single sign-on (enterprise plugin)

SSO is not part of this repository. It comes from a private plugin package, `@knowhow/enterprise`, supplied under the commercial
licence. There are no licence keys: the server has SSO only if the plugin is installed and named.

- **Absent (default).** `KNOWHOW_SSO_PLUGIN` unset: the server boots and works as before, password login only. Nothing is imported.
  Unsetting it later is the kill switch.
- **Install.** Add the package to the server image in your own build, from the private registry you were given access to, for
  example `npm install @knowhow/enterprise@<version> --registry=<your private registry URL>` into the `/app` that holds the
  server bundle. The runtime image prunes `node_modules` to the bundle's imports, so this needs its own image stage; no
  Dockerfile stage for it exists in this repo yet. The server never downloads the plugin at runtime.
- **Enable.** Set `KNOWHOW_SSO_PLUGIN=@knowhow/enterprise` (a bare package name only), `KNOWHOW_SSO_REDIRECT_BASE_URL` (https
  base of your server; http only on loopback) and the plugin's `KNOWHOW_SSO_ENCRYPTION_KEY` (base64 of 32 bytes). The plugin
  creates its own `enterprise_sso` schema in the same migration run. An IdP on a private address (for example an in-network
  Keycloak) is refused by default; set `KNOWHOW_SSO_ALLOW_PRIVATE_NETWORK=true` to allow it.
- **Named but broken.** If the package cannot be found or loaded, fails its version handshake, or `KNOWHOW_SSO_REDIRECT_BASE_URL`
  or the encryption key is missing, the server refuses to boot with an `sso-plugin: ...` error. It does not fall back to
  password-only.
- **Administrators** then configure SSO with the management API: [docs/tenant-guides/sso.md](docs/tenant-guides/sso.md).
  Design: [docs/adr/0009-tier1-plugin-loading-mechanism.md](docs/adr/0009-tier1-plugin-loading-mechanism.md).

Unverified: the private registry install, the image stage, and a real identity provider (Okta, Entra, Google) have not been
exercised.

## Licence

Free for individuals and for organizations under 50 employees and £5M revenue; above that you need a commercial licence. Plain-language summary: [docs/licensing-faq.md](docs/licensing-faq.md). The terms are in `LICENSE`. The client libraries and integrations are MIT, each with its own `LICENSE`.
