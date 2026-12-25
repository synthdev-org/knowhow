# 0012. Client packages and framework integrations: non-module, MCP-only, MIT

## Status

Accepted (2026-12-25). Built; nothing is published (see "Verification state").

## Context

Callers other than coding agents (scripts, services, agent frameworks, no-code tools) have only
the raw MCP endpoint today. `packages/knowhow-axi` serves terminals (ADR 0007). Teams asked for
typed libraries and framework adapters. The owner decided the scope: wrap the existing MCP
endpoint, add no REST surface, add no server tool, build no Go client.

## Decision

1. **New non-module packages, outside `tools/module-graph.json`** (same carve-out as ADR 0007):
   - `packages/client` - `@knowhow/client`, TypeScript, ESM, Node 20+.
   - `packages/client-py` - `knowhow-client` on PyPI, import `knowhow`, Python 3.10+, sync and async.
   - `packages/integrations/*` - `n8n-nodes-knowhow` (TypeScript, bundles the client) and four Python
     packages, `knowhow-langgraph`, `knowhow-crewai`, `knowhow-llamaindex`, `knowhow-openai-agents`.
   Each is an external network client of `mcp-server/` and the `agent-notes` listener. None has an
   in-process dependency edge into a module. Wire types are hand-written snake_case copies, not
   imports from `packages/mcp-server` or `packages/search`, so the server can change without
   breaking their build; drift is caught only by tests, not by the compiler.
2. **MCP-only wire.** Search, fetch, related and the `knowhow://projects` resource go over the
   existing streamable-HTTP MCP endpoint. Notes (`remember`, `forget`, get, list) use the existing
   agent-notes REST routes with their own URL and `agent_note_key`. No new REST surface, no new tool.
3. **Layering.** The clients are thin and flat (no domain/app/adapters split like ADR 0007), because
   they hold only wire mapping and error classification. The Python client shares one sans-IO
   protocol layer between the sync and async clients.
4. **Safety defaults carried by the integrations.** Retrieved text is untrusted: adapters wrap it in
   delimiters, escape it, and withhold or flag `injection_suspected` hits; write tools (`remember`,
   `forget`) are opt-in (`include_remember`, `notes`) or approval-gated (`approve_writes`). Errors
   never contain a credential; redirects are never followed; plain `http://` is refused except on
   loopback.
5. **Licence: MIT**, each package with its own `LICENSE` or `license` field, unlike the rest of the
   repo (see `docs/licensing-faq.md`).
6. **Repo plumbing.** `.dependency-cruiser.cjs` excludes `packages/client-py/`; `pnpm-workspace.yaml`
   includes `packages/integrations/*`; `tools/verify-publish-allowlist.test.ts` covers
   `@knowhow/client`'s tarball. `packages/client-py/tests/real_server.mts` imports the `mcp-server`
   adapter by relative path to run a real-server test; it is a test-only carve-out.
7. **CI and publishing.** `.github/workflows/ci-clients.yml` runs the gates;
   `publish-clients-npm.yml` and `publish-clients-py.yml` follow `publish-knowhow-axi.yml`
   (protected tag, approval Environment, provenance or PyPI trusted publishing, pinned SHAs).

## Why no Go client

No consumer asked for one, the MCP wire is small enough to call directly from Go, and a third
hand-maintained wire copy raises drift cost. Revisit if a Go consumer appears.

## Consequences

- Three hand-written copies of the wire contract (CLI, TS client, Python client) can drift.
- The integrations pin third-party frameworks (`crewai`, `langchain-core`, `llama-index-core`,
  `openai-agents` 0.30.x, `n8n-workflow` 3.7.3), so each framework major needs a re-check.
- Python integrations depend on `knowhow-client`, which is not on PyPI yet, so none installs from an
  index until it is published first.

## Verification state

Verified by running tests against local fakes and, for the Python client and `openai-agents`, the
real `mcp-server` HTTP adapter with faked ports. NOT verified: any real deployment, the notes
endpoints against the real listener, Python 3.10 and 3.13, a running n8n instance, any model run
inside a framework, any publish. Workflows have never run on GitHub.
