// The ONE E2E test in docs/plans/plan-deliver-axi-cli.md (Phase 5's own
// "Tests" section) — proves G3 (docs/specs/spec-knowhow-axi.md): the
// ACTUAL bundled `linux-x64` binary produced by
// `packages/knowhow-axi/scripts/build-binary.ts` runs with NO Node.js
// runtime on its `PATH` at all, against a real `mcp-http-server` instance.
//
// Distinct from `cli.integration.test.ts` (which spawns `tsx src/cli.ts` —
// the SOURCE entry point, with the real `process.env`'s PATH inherited) in
// two load-bearing ways: (1) it invokes `dist/bin/knowhow-axi`, the actual
// SEA-bundled binary CI would publish, not source run through a JS runtime;
// (2) the child process's env is built from scratch with a `PATH` containing
// only `/usr/bin:/bin` — no directory this repo's own `node`/`npm`/`tsx`
// live under — never inherited from `process.env`, so this test cannot pass
// by accident merely because the parent process happens to have a working
// `node` on its own PATH (rule-testing.md rule 8 — an E2E test exercises the
// real public entry point, here the binary itself, not a stand-in for it).
//
// Reuses `packages/mcp-server/src/adapters/http/mcp-http-server.integration.test.ts`'s
// own `createMcpServer(deps)`/`buildDeps()` fake-port construction, the same
// pattern `cli.integration.test.ts` already established for this package.
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createMcpServer, toonEncoder, type McpServerDeps } from "@knowhow/mcp-server";
import type { IdentityResolver } from "@knowhow/identity";
import { decode } from "@toon-format/toon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BINARY_PATH = path.join(__dirname, "..", "dist", "bin", "knowhow-axi");

// No `node`/`npm`/`tsx` directory anywhere on this list — deliberately NOT
// derived from `process.env.PATH`, so a locally-installed Node on the test
// runner's own PATH can never mask a real runtime dependency in the binary.
const STRIPPED_PATH = "/usr/bin:/bin";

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

function buildDeps(): McpServerDeps {
  return {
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
  };
}

async function listen(deps: McpServerDeps): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const { server, close } = createMcpServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}/mcp`, close };
}

// Deliberately `spawn` (async), NOT `spawnSync` — the real mcp-http-server
// this binary talks to runs in-process inside THIS SAME vitest worker;
// `spawnSync` would block the event loop the server needs to answer the
// child's own HTTP request (same reasoning as `cli.integration.test.ts`'s
// own `runCli`).
function runBinary(args: string[], env: Record<string, string | undefined>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(BINARY_PATH, args, { env: { PATH: STRIPPED_PATH, ...env } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`knowhow-axi binary child process timed out: ${args.join(" ")}`));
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

// Declared PREREQUISITE check (NOT rule-testing rule 5's forbidden "silent
// skip of a flaky test"): the SEA binary needs an official nodejs.org build and
// a separate build step a plain local checkout hasn't run. Locally: skip,
// loudly named. Under `CI`: the binary must have been built, so FAIL.
const binaryMissing = !existsSync(BINARY_PATH);
const binaryMissingMessage =
  `${BINARY_PATH} does not exist — run "pnpm --filter knowhow-axi run build && ` +
  `pnpm --filter knowhow-axi run build:binary" first (requires an official nodejs.org ` +
  `build with single-executable-application support compiled in; see ` +
  `packages/knowhow-axi/scripts/build-binary.ts's own header comment).`;
if (binaryMissing) {
  if (process.env.CI) {
    describe("knowhow-axi bundled binary — prerequisite", () => {
      it("dist/bin/knowhow-axi is built (required when CI is set)", () => {
        throw new Error(binaryMissingMessage);
      });
    });
  } else {
    console.warn(`[knowhow-axi e2e] SKIPPING whole suite: ${binaryMissingMessage}`);
  }
}

describe.skipIf(binaryMissing)("knowhow-axi bundled binary — E2E, no Node.js runtime on PATH (G3)", () => {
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

  it("performs a successful search round-trip through the actual bundled binary with no node/npm on PATH: valid TOON on stdout, exit 0", async () => {
    const { status, stdout, stderr } = await runBinary(["search", "hello"], {
      KNOWHOW_MCP_URL: baseUrl,
      KNOWHOW_API_KEY: VALID_TOKEN,
    });

    expect(status).toBe(0);
    expect(stderr).toBe("");

    const decoded = decode(stdout) as {
      result_count: string;
      results: Array<{ ref: string; content: string }>;
      has_more: boolean;
    };
    expect(decoded.result_count).toBe("1 result");
    expect(decoded.results).toEqual([expect.objectContaining({ ref: "chunk:c1", content: "hello world" })]);
    expect(decoded.has_more).toBe(false);
  });

  it("exits 11 (AUTH_FAILURE) through the actual bundled binary when KNOWHOW_API_KEY is absent from the child's env", async () => {
    const { status, stdout, stderr } = await runBinary(["search", "hello"], {
      KNOWHOW_MCP_URL: baseUrl,
      // Deliberately no KNOWHOW_API_KEY.
    });

    expect(status).toBe(11);
    expect(stdout).toBe("");
    expect(stderr).toBe("No credential given: set KNOWHOW_API_KEY\n");
  });
});
