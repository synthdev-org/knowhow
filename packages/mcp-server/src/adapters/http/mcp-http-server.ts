// The ONE adapter mcp-server/ owns (docs/plans/plan-phase-4.md "F.
// mcp-server"): `StreamableHTTPServerTransport`, stateless, mounted at
// `/mcp`, plus `GET /health` and `GET /ready`. This file is the sole place
// in the module that imports `@modelcontextprotocol/sdk` and touches
// `node:http` framework types directly — every other file (domain/, app/,
// adapters/http/edge.ts, adapters/http/tool-registrations.ts's own
// call-outs) is plain TypeScript, unit-tested without any of this.
//
// STATELESS PER-REQUEST SERVER (the SDK's documented pattern for a
// session-less deployment): a brand-new `McpServer` + `StreamableHTTPServer
// Transport` pair is constructed for EVERY incoming `/mcp` request, with its
// tool handlers closing over THAT request's already-resolved `Principal` —
// never a shared, long-lived server whose handlers would have to thread
// per-call identity through some other side channel. This is also what
// makes "access_level/tenant_id are never caller-supplied" structurally
// true at the transport layer: identity is resolved once, before the
// per-request server is even constructed, and nothing downstream can
// override it.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import type { Principal } from "@knowhow/identity";

import { McpAuthError } from "../../domain/auth-error.js";
import { McpLicenseError } from "../../domain/license-error.js";
import type { McpServerDeps } from "../../app/ports.js";
import { authenticateRequest } from "./edge.js";
import { decideLicenseGate, type LicenseGateDecision } from "./license-gate.js";
import { registerTools } from "./tool-registrations.js";

export interface McpHttpServerOptions {
  /**
   * `GET /ready` returns 200 only once this resolves `true` — per
   * spec-mcp-server.md "Transport & operational endpoints": "once
   * search/app.Search can be invoked successfully against real
   * dependencies". `mcp-server/` has no dependency edge to `indexing/`/
   * `tenancy/`, so it cannot itself probe Postgres reachability — the
   * composition root (a later stage) injects whatever check is meaningful
   * for its wiring. Defaults to always-ready (JUDGMENT CALL — see this
   * stage's final report) so `/ready` still behaves sanely with no check
   * configured, rather than permanently 503ing.
   */
  readinessCheck?: () => Promise<boolean>;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) {
    return undefined;
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function handleMcpRequest(req: IncomingMessage, res: ServerResponse, deps: McpServerDeps): Promise<void> {
  let principal: Principal;
  try {
    principal = await authenticateRequest({ authorization: req.headers.authorization }, deps.identityResolver);
  } catch (cause) {
    if (cause instanceof McpAuthError) {
      sendJson(res, cause.httpStatus, { error: cause.reason });
      return;
    }
    throw cause;
  }

  // Second request-edge gate, immediately after identity resolves and before any
  // search/app call (spec-mcp-server.md "Licensing"; spec-licensing.md §8.3) — a
  // thrown getStatus() is a caught port failure, mapped to the SAME refusal
  // response as a confirmed `disabled` status (never silently served), but logged
  // distinctly here at error severity so a licensing-backend outage is visible.
  let gateDecision: LicenseGateDecision;
  try {
    const status = await deps.licenseStatusProvider.getStatus(principal.tenantId);
    gateDecision = decideLicenseGate({ ok: true, status });
  } catch (cause) {
    // eslint-disable-next-line no-console
    console.error("mcp-server: licenseStatusProvider.getStatus threw — refusing request", cause);
    gateDecision = decideLicenseGate({ ok: false });
  }

  if (gateDecision.kind === "refuse_license_invalid" || gateDecision.kind === "refuse_error") {
    const licenseError = McpLicenseError.fromDecision(gateDecision);
    sendJson(res, licenseError.httpStatus, { error_code: "LICENSE_INVALID", message: licenseError.message });
    return;
  }

  const licenseWarning = gateDecision.kind === "serve_with_warning" ? { reason: gateDecision.reason, disablesAt: gateDecision.disablesAt } : undefined;

  const parsedBody = await readJsonBody(req);

  const server = new McpServer({ name: "knowhow", version: "0.0.0" });
  registerTools(server, deps, principal, licenseWarning);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}

/**
 * Constructs the mcp-server/ HTTP app. Every dependency is a constructor
 * argument (architecture rule 5) — `deps.identityResolver` is `identity/`'s
 * `IdentityResolver`/`ApiKeyResolver`, and `deps.search`/`getRef`/
 * `getRelated` are `search/app`'s three `Query` use cases. The composition
 * root (a later stage) supplies the concrete instances; this module never
 * constructs a `PgApiKeyStore`/`ApiKeyResolver` itself (rule 5).
 */
export function createMcpServer(deps: McpServerDeps, options: McpHttpServerOptions = {}): { server: Server; close: () => Promise<void> } {
  const readinessCheck = options.readinessCheck ?? (() => Promise.resolve(true));

  const httpServer = createServer((req, res) => {
    const url = req.url ?? "/";

    if (url === "/health" && req.method === "GET") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    if (url === "/ready" && req.method === "GET") {
      readinessCheck()
        .then((ready) => sendJson(res, ready ? 200 : 503, { ready }))
        .catch(() => sendJson(res, 503, { ready: false }));
      return;
    }

    if (url.startsWith("/mcp") && req.method === "POST") {
      handleMcpRequest(req, res, deps).catch((cause: unknown) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: "internal_error" });
        }
        // eslint-disable-next-line no-console
        console.error("mcp-server: unhandled error handling /mcp request", cause);
      });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  });

  return {
    server: httpServer,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
