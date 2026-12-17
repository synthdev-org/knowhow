# knowhow

A knowledge base that indexes content from multiple sources (Confluence, Slack, GitHub, local
git repos, webhooks) and exposes it to LLM agents over MCP. See `CLAUDE.md` and
`docs/documentation_index.md` for the full architecture and spec set.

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

## Single sign-on

A tenant can sign in through its own OpenID Connect identity provider; SSO is off until the
`ACCOUNTS_OIDC_*` variables are set. See `docs/tenant-guides/sso.md`.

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

## Dogfooding: indexing your own local projects

You can point knowhow's `code/` connector at local git repositories and query them from an
MCP client (Claude Code, `knowhow-axi`, etc.). Rough steps:

1. **Start the stack** — `just dev`.

2. **Register a tenant/admin account:**
   ```
   curl -i -c cookies.txt -X POST http://localhost:3660/api/accounts/register \
     -H 'Content-Type: application/json' \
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
