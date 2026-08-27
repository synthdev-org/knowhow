// The ONE integration test knowhow-axi/ owns (rule-testing rule 7 — real
// dependencies, not mocks): proves knowhow-axi's OWN adapters/mcp-client.ts
// wiring (docs/plans/plan-deliver-axi-cli.md Phase 1 "Tests > Integration")
// against a REAL running mcp-http-server instance — not a faked transport,
// unlike mcp-client.test.ts's own unit suite. Spawns the real CLI as a child
// process via `tsx src/cli.ts` (Phase 5's bundled binary doesn't exist yet),
// so this exercises the actual entry point (`main()`'s real argv/env/process
// wiring), not just `dispatch()`'s already-unit-tested internals.
//
// Reuses `packages/mcp-server/src/adapters/http/mcp-http-server.integration.test.ts`'s
// own `createMcpServer(deps)` construction, `buildDeps()` fake-port pattern
// (faked search/getRef/getRelated/identityResolver/licenseStatusProvider —
// the exact boundary that file already draws), its unauthenticated-request
// fixture (a wrong bearer token against the real `authenticateRequest` gate),
// and its disabled-license (402) / getStatus-throws (503) fixtures — both
// reused directly, not reinvented, per this task's own instruction.
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createMcpServer, toonEncoder, type McpServerDeps } from "@knowhow/mcp-server";
import type { IdentityResolver } from "@knowhow/identity";
import { ambiguousReference, InvalidRefError } from "@knowhow/search";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_TS_PATH = path.join(__dirname, "cli.ts");
const TSX_BIN = path.join(__dirname, "..", "node_modules", ".bin", "tsx");

const VALID_TOKEN = "valid-test-token";
const REAL_TENANT = "tenant-real";

const fakeIdentityResolver: IdentityResolver = {
  resolve: async (credential) => {
    if (credential.kind === "api_key" && credential.token === VALID_TOKEN) {
      return { ok: true, principal: { tenantId: REAL_TENANT, accessLevel: "internal", subject: "test-key" } };
    }
    return { ok: false, reason: "unauthenticated" };
  },
};

function buildDeps(overrides: Partial<McpServerDeps> = {}): McpServerDeps {
  return {
    licenseStatusProvider: { getStatus: async () => ({ state: "valid" }) },
    search: {
      execute: async () => ({
        results: [
          {
            ref: { type: "chunk", id: "c1" },
            content: "hello world",
            score: 0.75,
            factContext: null,
            summary: null,
            matchedExcerpt: null,
            conflictFlag: null,
          },
        ],
        plan: {
          strategy: "raw",
          hydeFallback: false,
          rerank: { applied: false, fallback: false },
          inference: { outcome: "nothing", widened: false, componentsApplied: false },
        },
      }),
    },
    getRef: { execute: async () => ({ kind: "NotFound" as const }) },
    getRelated: { execute: async () => ({ kind: "NotFound" as const }) },
    identityResolver: fakeIdentityResolver,
    compactFactContextEnabled: false,
    toonEncodingEnabled: true,
    toonEncoder,
    ...overrides,
  };
}

async function listen(deps: McpServerDeps): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const { server, close } = createMcpServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}/mcp`, close };
}

/** A loopback port with nothing listening on it — guaranteed connection-refused. */
async function unusedLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

// Deliberately `spawn` (async), NOT `spawnSync`: the real mcp-http-server
// this CLI talks to runs in-process inside THIS SAME vitest worker.
// `spawnSync` blocks the parent's entire event loop until the child exits,
// which would starve that in-process server of the ability to ever accept
// or answer the child's own HTTP request — a real hang, not a translation
// bug in mcp-client.ts (confirmed by reproducing it directly outside vitest
// before switching to `spawn`).
function runCli(args: string[], env: Record<string, string | undefined>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX_BIN, [CLI_TS_PATH, ...args], { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`knowhow-axi CLI child process timed out: ${[...args].join(" ")}`));
    }, 20_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe("knowhow-axi CLI — real MCP transport integration", () => {
  let close: () => Promise<void>;
  let baseUrl: string;

  beforeEach(async () => {
    const listening = await listen(buildDeps());
    close = listening.close;
    baseUrl = listening.baseUrl;
  });

  afterEach(async () => {
    await close();
  });

  it("with --json, performs a real search round-trip against a real mcp-http-server instance: exit 0, valid JSON on stdout (R1.1)", async () => {
    const { status, stdout, stderr } = await runCli(["search", "hello", "--json"], {
      KNOWHOW_MCP_URL: baseUrl,
      KNOWHOW_API_KEY: VALID_TOKEN,
    });

    expect(status).toBe(0);
    expect(stderr).toBe("");

    const parsed = JSON.parse(stdout) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    expect(parsed.isError).not.toBe(true);
    const textBlock = parsed.content.find((block) => block.type === "text");
    expect(textBlock?.text).toBeDefined();
    const inner = JSON.parse(textBlock!.text!) as { results: Array<{ ref: string; content: string }>; has_more: boolean };
    expect(inner.results).toEqual([expect.objectContaining({ ref: "chunk:c1", content: "hello world" })]);
    expect(inner.has_more).toBe(false);
  });

  it("by default (no --json), performs a real search round-trip and prints TOON-encoded, field-narrowed stdout", async () => {
    const { status, stdout, stderr } = await runCli(["search", "hello"], {
      KNOWHOW_MCP_URL: baseUrl,
      KNOWHOW_API_KEY: VALID_TOKEN,
    });

    expect(status).toBe(0);
    expect(stderr).toBe("");
    // Valid JSON parsing of TOON's own tabular/key:value output fails —
    // proves the default stdout genuinely isn't JSON, not just that it
    // happens to decode as TOON.
    expect(() => JSON.parse(stdout)).toThrow();

    const decoded = decode(stdout) as {
      result_count: string;
      results: Array<{ ref: string; content: string; fact_context: unknown }>;
      has_more: boolean;
    };
    expect(decoded.result_count).toBe("1 result");
    expect(decoded.results).toEqual([
      expect.objectContaining({ ref: "chunk:c1", content: "hello world", fact_context: null }),
    ]);
    expect(decoded.has_more).toBe(false);
  });

  it("exits 10 (TRANSPORT_FAILURE) on a connection failure against an unreachable URL", async () => {
    const deadPort = await unusedLoopbackPort();

    const { status, stdout, stderr } = await runCli(["search", "hello"], {
      KNOWHOW_MCP_URL: `http://127.0.0.1:${deadPort}/mcp`,
      KNOWHOW_API_KEY: VALID_TOKEN,
      KNOWHOW_AXI_TIMEOUT_MS: "5000",
    });

    expect(status).toBe(10);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/connection refused/);
  });

  // Reuses mcp-http-server.integration.test.ts's own unauthenticated-request
  // fixture: an invalid bearer token hits the REAL `authenticateRequest`
  // gate (fakeIdentityResolver resolves `ok: false` for anything but
  // VALID_TOKEN) and gets a real 401 `{ error: "unauthenticated" }` back
  // over the wire, proving mcp-client.ts's HTTP-error translation for that
  // shape against the real server, not a faked transport.
  it("exits 11 (AUTH_FAILURE) against the real authenticateRequest gate for an invalid credential", async () => {
    const { status, stdout, stderr } = await runCli(["search", "hello"], {
      KNOWHOW_MCP_URL: baseUrl,
      KNOWHOW_API_KEY: "wrong-token",
    });

    expect(status).toBe(11);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/unauthenticated/);
  });

  // Reuses mcp-http-server.integration.test.ts's own disabled-license (402)
  // fixture directly.
  it("exits 12 (LICENSE_INVALID) for a disabled license status (402), reusing the real license gate", async () => {
    const listening = await listen(
      buildDeps({
        licenseStatusProvider: {
          getStatus: async () => ({ state: "disabled", reason: "revoked", notValidSince: new Date("2026-01-01T00:00:00Z") }),
        },
      }),
    );
    try {
      const { status, stdout, stderr } = await runCli(["search", "hello"], {
        KNOWHOW_MCP_URL: listening.baseUrl,
        KNOWHOW_API_KEY: VALID_TOKEN,
      });

      expect(status).toBe(12);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/revoked/);
    } finally {
      await listening.close();
    }
  });

  // Reuses mcp-http-server.integration.test.ts's own getStatus-throws (503)
  // fixture directly — a distinct real-server failure mode from the
  // confirmed-disabled case above, mapped to the SAME exit code (12) per
  // mcp-client.ts's own translation, which reads the response body's shape
  // (`error_code: "LICENSE_INVALID"`) rather than the numeric HTTP status.
  it("exits 12 (LICENSE_INVALID) when licenseStatusProvider.getStatus throws (503), distinct real-server case from disabled", async () => {
    const listening = await listen(
      buildDeps({
        licenseStatusProvider: {
          getStatus: async () => {
            throw new Error("licensing backend unreachable");
          },
        },
      }),
    );
    try {
      const { status, stdout, stderr } = await runCli(["search", "hello"], {
        KNOWHOW_MCP_URL: listening.baseUrl,
        KNOWHOW_API_KEY: VALID_TOKEN,
      });

      expect(status).toBe(12);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/license_check_failed/);
    } finally {
      await listening.close();
    }
  });

  // Phase 3 (R6.1/R6.2) — three tool-level structured-error cases, each
  // driving the REAL mcp-server/ toToolResult path (an isError: true,
  // successful CallToolResult, not a thrown network error) via a fixture
  // search/getRef/getRelated port that throws/returns the exact shape
  // packages/mcp-server/src/domain/errors.ts's notFound()/invalidArgument()/
  // ambiguousReference() helpers produce — not a hand-faked tool-error body.
  it("exits 1 (NOT_FOUND) for a fetch ref the fixture getRef reports NotFound for", async () => {
    // Reuses beforeEach's default buildDeps(), whose getRef fixture already
    // returns { kind: "NotFound" } — fetch-tool.ts's own NOT_FOUND branch.
    const { status, stdout, stderr } = await runCli(["fetch", "doc:does-not-exist"], {
      KNOWHOW_MCP_URL: baseUrl,
      KNOWHOW_API_KEY: VALID_TOKEN,
    });

    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toBe('knowhow-axi: NOT_FOUND: ref "doc:does-not-exist" not found\n');
  });

  it("exits 3 (INVALID_ARGUMENT) for a fetch ref the fixture getRef rejects with InvalidRefError", async () => {
    const listening = await listen(
      buildDeps({
        getRef: {
          execute: async () => {
            throw new InvalidRefError("entity:not-a-fetch-ref", "entity: refs are invalid for knowhow_fetch");
          },
        },
      }),
    );
    try {
      const { status, stdout, stderr } = await runCli(["fetch", "entity:not-a-fetch-ref"], {
        KNOWHOW_MCP_URL: listening.baseUrl,
        KNOWHOW_API_KEY: VALID_TOKEN,
      });

      expect(status).toBe(3);
      expect(stdout).toBe("");
      expect(stderr).toBe(
        'knowhow-axi: INVALID_ARGUMENT: invalid ref "entity:not-a-fetch-ref": entity: refs are invalid for knowhow_fetch\n',
      );
    } finally {
      await listening.close();
    }
  });

  it("exits 2 (AMBIGUOUS_REFERENCE) for a related entity_ref the fixture getRelated resolves to multiple candidates", async () => {
    const listening = await listen(
      buildDeps({
        getRelated: {
          execute: async () =>
            ambiguousReference([
              { id: "e1", name: "Acme", type: "organization" },
              { id: "e2", name: "Acme", type: "person" },
            ]),
        },
      }),
    );
    try {
      const { status, stdout, stderr } = await runCli(["related", "Acme"], {
        KNOWHOW_MCP_URL: listening.baseUrl,
        KNOWHOW_API_KEY: VALID_TOKEN,
      });

      expect(status).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/^knowhow-axi: AMBIGUOUS_REFERENCE: /);
    } finally {
      await listening.close();
    }
  });
});
