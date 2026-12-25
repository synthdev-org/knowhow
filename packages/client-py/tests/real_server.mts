// Starts the REAL mcp-server HTTP adapter with faked ports (no DB, no credentials) and prints its port.
// Used only by tests/test_real_server.py; run from the repo root: pnpm exec tsx <this file>.
import type { AddressInfo } from "node:net";
import { createMcpServer } from "../../mcp-server/src/adapters/http/mcp-http-server.js";
import { toonEncoder } from "../../mcp-server/src/adapters/toon-encoding.js";

const uuid = "11111111-1111-4111-8111-111111111111";
const deps: any = {
  search: { execute: async () => ({
    results: [{ ref: { type: "chunk", id: uuid }, content: "hello world", score: 0.75, factContext: null,
      summary: null, matchedExcerpt: null, conflictFlag: null }],
    plan: { strategy: "raw", hydeFallback: false, rerank: { applied: false, fallback: false },
      inference: { outcome: "nothing", widened: false, componentsApplied: false } } }) },
  getRef: { execute: async () => ({ kind: "NotFound" as const }) },
  getRelated: { execute: async (ref: string) => ref.endsWith("missing") ? { kind: "NotFound" as const } : {
    entity: { id: "e1", name: "Billing", type: "service" },
    related: [{ entity: { id: "e2", name: "Ledger", type: "service" }, rel: "DEPENDS_ON", weight: 0.5, pathDepth: 1, factContext: null }] } },
  identityResolver: { resolve: async (c: any) => c.kind === "api_key" && c.token === "good-key"
    ? { ok: true, principal: { tenantId: "t", accessLevel: "internal", subject: "s" } }
    : { ok: false, reason: "unauthenticated" } },
  projectCatalog: { listProjects: async () => ({ status: "ok" as const, truncated: false,
    projects: [{ name: "billing", enabled: true, scopes: ["project:billing"] }] }) },
  compactFactContextEnabled: false, toonEncodingEnabled: true, toonEncoder,
};
const { server } = createMcpServer(deps, { readinessCheck: () => Promise.resolve(true) });
server.listen(0, "127.0.0.1", () => console.log((server.address() as AddressInfo).port));
