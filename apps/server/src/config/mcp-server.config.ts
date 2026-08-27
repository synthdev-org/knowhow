// Config namespace: MCP_SERVER_* (docs/plans/plan-phase-0.md §D3; architecture
// rule 13 — reads only its own module's env vars).
//
// `mcp-server/` "may need little or no config" (§D3) — it is a thin adapter
// over `search/app` (spec-mcp-server.md) with no adapters of its own beyond
// its transport. Phase 0 stub: only the transport port is surfaced today.

import { enabledUnlessLiterallyFalse } from "./parse-boolean.js";
import { parseOptionalPort } from "./parse-port.js";

export interface McpServerConfig {
  port?: number;
  // MCP_COMPACT_FACT_CONTEXT_ENABLED (docs/plans/plan-axi-mcp-adaptation.md
  // Phase 2; spec-axi.md R2.1-R2.4, "Rollout & Release Safety") — the
  // compact-by-default `fact_context` kill switch. This is the one
  // requirement in that plan that changes existing callers' default output
  // shape once enabled, so it gets the same default-**off** `=== "true"`
  // convention `identity.config.ts` uses for `IDENTITY_OAUTH_ENABLED`
  // (ENRICHMENT_ENABLED's pattern), NOT the `enabledUnlessLiterallyFalse`
  // default-**on** convention every default-on per-feature flag in this
  // repo uses (e.g. `SEARCH_RERANK_ENABLED`) — the plan's Rollout note
  // requires validation "against the golden-set benchmark and real traffic"
  // before flipping default-on, matching how `SEARCH_RERANK_ENABLED` only
  // flipped to default-on after its own real validation run.
  compactFactContextEnabled: boolean;
  // TOON_ENCODING_ENABLED (docs/plans/plan-axi-mcp-adaptation.md Phase 3
  // Step 5; spec-axi.md R1.1-R1.4). UNLIKE `compactFactContextEnabled`
  // above, this is default-**on** (`enabledUnlessLiterallyFalse`, the SAME
  // convention `SEARCH_RERANK_ENABLED` uses) — TOON encoding is already
  // caller-opt-in via each tool's `response_format` input field, so this
  // flag is not an adoption gate, only a fast, code-revert-free emergency
  // OFF switch for a compromised/misbehaving pinned dependency (Security
  // review "Secrets/supply chain").
  toonEncodingEnabled: boolean;
}

export function loadMcpServerConfig(): McpServerConfig {
  return {
    port: parseOptionalPort("MCP_SERVER_PORT", process.env.MCP_SERVER_PORT),
    compactFactContextEnabled: process.env.MCP_COMPACT_FACT_CONTEXT_ENABLED === "true",
    toonEncodingEnabled: enabledUnlessLiterallyFalse(process.env.TOON_ENCODING_ENABLED),
  };
}
