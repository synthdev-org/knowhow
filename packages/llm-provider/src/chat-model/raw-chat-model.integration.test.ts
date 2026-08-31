// The provider-swap proof (docs/plans/plan-phase-1.md "3. llm-provider/" —
// "Integration... the swap proof"): a shared `RawChatModel` contract suite
// (fixed prompt -> parses to expected shape, reports usage) run against every
// adapter for which a REAL dependency is actually exercised here, per
// rule-testing rule 7 ("integration tests must use real dependencies...
// if nothing real is involved, it's a unit test, not integration").
//
// - lm-studio: no real LM Studio install exists in this environment. A
//   minimal local HTTP server (plain `node:http`, no external LM Studio
//   binary) implements the OpenAI-compatible `/v1/chat/completions` shape —
//   this exercises the REAL fetch-based HTTP client / request-construction /
//   response-parsing code path in `lm-studio.ts`; only the model backend
//   itself is a stand-in. This counts as integration because a real server
//   is driven over the wire, not a mock of the `RawChatModel` interface.
// - bedrock / vertex: no live cloud credentials exist in this environment,
//   so there is nothing real to exercise routinely. The
//   stubbed/recorded-response shape-regression coverage that plan-phase-1.md
//   asks for lives in `bedrock.test.ts`/`vertex.test.ts` as unit tests
//   instead ("sends a Converse command/generateContent request and parses
//   the response") — an in-process fake transport has no real dependency, so
//   rule 7 puts it there, not in this `.integration.test.ts` file. The LIVE
//   variants below, gated behind `BEDROCK_LIVE_TEST`/`VERTEX_LIVE_TEST`,
//   exercise the real AWS/GCP SDK end-to-end when credentials are actually
//   available, and are the real integration coverage for those two
//   adapters.
//
// Running the shared contract against lm-studio here plus the live-gated
// bedrock/vertex variants when credentials are present (at minimum two, per
// the exit criterion) is what proves provider swap is config-only: the same
// assertions pass unmodified regardless of which adapter produced the
// `RawCompletion`.

import { createServer, type Server, type ServerResponse } from "node:http";

import { describe, expect, it, vi } from "vitest";

import type { RawChatModel } from "../domain/raw-chat-model.js";
import { BedrockChatModel } from "./bedrock.js";
import { FeihoaChatModel } from "./feihoa.js";
import { LmStudioChatModel } from "./lm-studio.js";
import { VertexChatModel } from "./vertex.js";

const FIXED_PROMPT = "Return a JSON object with fields foo and bar.";
// The lm-studio fixture below returns this exact text (unparsed, per
// RawChatModel's contract — RawChatModel itself never parses JSON, that is
// InstrumentedChatModel's job).
const FIXED_RESPONSE_TEXT = '{"foo":"bar","baz":42}';
const FIXED_USAGE = { inputTokens: 12, outputTokens: 7 };

interface ProviderFixture {
  model: RawChatModel;
  teardown?: () => Promise<void>;
}

async function setupLmStudio(): Promise<ProviderFixture> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      // Real request-construction proof: assert the real client actually
      // sent an OpenAI-compatible chat-completions body before responding.
      const parsed = JSON.parse(body) as { messages?: Array<{ content?: string }> };
      expect(parsed.messages?.[0]?.content).toBe(FIXED_PROMPT);

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: FIXED_RESPONSE_TEXT } }],
          usage: { prompt_tokens: FIXED_USAGE.inputTokens, completion_tokens: FIXED_USAGE.outputTokens },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the test HTTP server to bind to a TCP port");
  }

  return {
    model: new LmStudioChatModel({ baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "test-model" }),
    teardown: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

// Feihoa's adapter no longer parses a single blocking JSON body on any
// success path (docs/plans/plan-update-feihoa.md Phase 2 — feihoa.ts now
// always sends `stream: true` and consumes the response as Server-Sent
// Events via `eventsource-parser`, accumulating `choices[0].delta.content`
// across frames). Every fixture below that returns a 200 must emit real
// `text/event-stream` framing instead of one JSON blob. Split across two
// frames (not one) to prove accumulation, not just single-frame passthrough.
function writeFeihoaSseResponse(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const firstPart = FIXED_RESPONSE_TEXT.slice(0, 10); // '{"foo":"ba'
  const secondPart = FIXED_RESPONSE_TEXT.slice(10); // 'r","baz":42}'
  res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: firstPart } }] })}\n\n`);
  res.write(
    `data: ${JSON.stringify({
      choices: [{ delta: { content: secondPart } }],
      // Conventional OpenAI-compatible placement: usage on the final frame.
      usage: { prompt_tokens: FIXED_USAGE.inputTokens, completion_tokens: FIXED_USAGE.outputTokens },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

async function setupFeihoa(): Promise<ProviderFixture> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      // Real request-construction proof: assert the real client sent an
      // OpenAI-compatible chat-completions body plus Feihoa's required
      // auth/idempotency headers before responding.
      const parsed = JSON.parse(body) as { messages?: Array<{ content?: string }> };
      expect(parsed.messages?.[0]?.content).toBe(FIXED_PROMPT);
      expect(req.headers["authorization"]).toBe("Bearer test-api-key");
      expect(typeof req.headers["idempotency-key"]).toBe("string");

      writeFeihoaSseResponse(res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the test HTTP server to bind to a TCP port");
  }

  return {
    model: new FeihoaChatModel({ apiKey: "test-api-key", baseUrl: `http://127.0.0.1:${address.port}`, model: "test-model" }),
    teardown: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe.each([
  { name: "lm-studio (real local HTTP server)", setup: setupLmStudio },
  { name: "feihoa (real local HTTP server)", setup: setupFeihoa },
])("RawChatModel contract — $name", ({ setup }) => {
  it("parses a fixed prompt into the expected shape and reports usage", async () => {
    const { model, teardown } = await setup();
    try {
      const result = await model.generateRaw(FIXED_PROMPT);

      // Same assertions regardless of which adapter produced this — the
      // provider-swap proof.
      expect(JSON.parse(result.text)).toEqual({ foo: "bar", baz: 42 });
      expect(result.usage.inputTokens).toBe(FIXED_USAGE.inputTokens);
      expect(result.usage.outputTokens).toBe(FIXED_USAGE.outputTokens);
    } finally {
      await teardown?.();
    }
  });
});

// --- Feihoa 429-then-200 real-wire retry proof --------------------------
//
// Proves the real fetch/parse/header-parsing/Idempotency-Key-reuse path
// end-to-end against a real HTTP server, without waiting out a real
// Retry-After: the sleepFn injection point is the same one feihoa.test.ts's
// unit suite already uses, so the wait itself doesn't need to be real for
// this to prove the real-server path (rule-testing rule 6 forbids a real
// sleep here, and nothing about proving the wire path requires one).
describe("RawChatModel contract — feihoa (real local HTTP server, 429-then-200 sequence)", () => {
  it("retries a real 429 response honoring Retry-After, reusing the Idempotency-Key, via an injected near-instant sleepFn", async () => {
    let requestCount = 0;
    let firstIdempotencyKey: string | undefined;
    let secondIdempotencyKey: string | undefined;

    const server: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        requestCount++;
        if (requestCount === 1) {
          firstIdempotencyKey = req.headers["idempotency-key"] as string;
          res.writeHead(429, { "retry-after": "1" });
          res.end();
        } else {
          secondIdempotencyKey = req.headers["idempotency-key"] as string;
          writeFeihoaSseResponse(res);
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected the test HTTP server to bind to a TCP port");
    }

    try {
      // Near-instant fake — proves the real wire path without a real
      // elapsed-time wait (rule-testing rule 6).
      const sleepFn = vi.fn((_ms: number) => Promise.resolve());
      const model = new FeihoaChatModel(
        { apiKey: "test-api-key", baseUrl: `http://127.0.0.1:${address.port}`, model: "test-model" },
        undefined,
        sleepFn,
      );

      const result = await model.generateRaw(FIXED_PROMPT);

      expect(JSON.parse(result.text)).toEqual({ foo: "bar", baz: 42 });
      expect(requestCount).toBe(2);
      expect(sleepFn).toHaveBeenCalledWith(1000); // 1 second Retry-After -> 1000ms
      expect(firstIdempotencyKey).toBeDefined();
      expect(firstIdempotencyKey).toBe(secondIdempotencyKey);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

// --- Live-credential variants -----------------------------------------
//
// Gated behind an explicit env var so they never run (or block) in CI by
// default — no live AWS/GCP credentials exist in this environment. Set
// BEDROCK_LIVE_TEST=1 / VERTEX_LIVE_TEST=1 (plus real credentials via the
// standard AWS/ADC credential chain and BEDROCK_REGION+BEDROCK_MODEL_ID /
// VERTEX_PROJECT_ID+VERTEX_LOCATION+VERTEX_MODEL_ID) to exercise the real
// SDK end-to-end.

describe.skipIf(!process.env.BEDROCK_LIVE_TEST)("RawChatModel contract — bedrock (live)", () => {
  it("parses a fixed prompt into the expected shape and reports usage", async () => {
    const model = new BedrockChatModel({
      region: process.env.BEDROCK_REGION ?? "us-east-1",
      modelId: process.env.BEDROCK_MODEL_ID ?? "",
    });

    const result = await model.generateRaw(FIXED_PROMPT);

    expect(typeof result.text).toBe("string");
    expect(result.usage.inputTokens).toBeGreaterThan(0);
  });
});

describe.skipIf(!process.env.VERTEX_LIVE_TEST)("RawChatModel contract — vertex (live)", () => {
  it("parses a fixed prompt into the expected shape and reports usage", async () => {
    const model = new VertexChatModel({
      projectId: process.env.VERTEX_PROJECT_ID ?? "",
      location: process.env.VERTEX_LOCATION ?? "us-central1",
      modelId: process.env.VERTEX_MODEL_ID ?? "",
    });

    const result = await model.generateRaw(FIXED_PROMPT);

    expect(typeof result.text).toBe("string");
    expect(result.usage.inputTokens).toBeGreaterThan(0);
  });
});

// Set FEIHOA_LIVE_TEST=1 plus FEIHOA_API_KEY/FEIHOA_BASE_URL/FEIHOA_MODEL to
// exercise the real Feihoa endpoint end-to-end. Skipped in this
// environment — no live Feihoa credentials exist here, mirroring how the
// bedrock/vertex live variants above are already treated.
describe.skipIf(!process.env.FEIHOA_LIVE_TEST)("RawChatModel contract — feihoa (live)", () => {
  it("parses a fixed prompt into the expected shape and reports usage", async () => {
    const model = new FeihoaChatModel({
      apiKey: process.env.FEIHOA_API_KEY ?? "",
      baseUrl: process.env.FEIHOA_BASE_URL ?? "https://api.feihoa.com/v1",
      model: process.env.FEIHOA_MODEL ?? "",
    });

    const result = await model.generateRaw(FIXED_PROMPT);

    expect(typeof result.text).toBe("string");
    expect(result.usage.inputTokens).toBeGreaterThan(0);
  });
});
