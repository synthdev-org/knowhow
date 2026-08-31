import type { Meter } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_FEIHOA_CHUNK_GAP_TIMEOUT_MS,
  DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS,
  DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS,
  FeihoaChatModel,
  FeihoaQueueTimeoutError,
  FeihoaRequestTimeoutError,
  FeihoaStreamStalledError,
  MAX_ACCUMULATED_BYTES,
  type FeihoaConfig,
} from "./feihoa.js";
import type { FetchLike } from "./lm-studio.js";

/** Structural stand-in for `ReadableStreamDefaultReader.read()`'s return
 * shape, used instead of the DOM lib's own `ReadableStreamReadResult<T>`
 * name — that global name resolved fine locally but was NOT found by a
 * clean Docker build's `tsc -b` (same divergence `feihoa.ts` itself avoids
 * by inferring `reader.read()`'s type rather than naming it). Every fake
 * `getReader()` below is cast `as unknown as ReadableStream<Uint8Array>`
 * regardless, so this only needs to be structurally close enough. */
type FakeReadResult = { done: boolean; value?: Uint8Array };

/** For the 429/503/409/transport-error/malformed-status paths — none of
 * these ever reach `parseResponse`'s streaming-body read (either the status
 * is non-OK, so `generateRaw` never calls `parseResponse` at all, or the
 * attempt fails before headers arrive), so a flat `.text()`-shaped fake
 * response is still the right tool for them. NEVER used for a 200/OK
 * response — those must go through `fakeSseResponse` below since `200`
 * always reaches the streaming-body reader. */
function fakeResponse(opts: { ok?: boolean; status?: number; statusText?: string; text?: string; headers?: Record<string, string> }): Response {
  const status = opts.status ?? (opts.ok === false ? 500 : 200);
  const ok = opts.ok ?? (status >= 200 && status < 300);
  if (ok) {
    throw new Error("fakeResponse() must not be used for an ok/2xx response — use fakeSseResponse() instead (see this helper's doc comment)");
  }
  const bodyText = opts.text ?? JSON.stringify({});
  const headersMap = new Map(Object.entries(opts.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));

  return {
    ok,
    status,
    statusText: opts.statusText ?? "Error",
    text: () => Promise.resolve(bodyText),
    headers: { get: (name: string) => headersMap.get(name.toLowerCase()) ?? null },
  } as unknown as Response;
}

/** Builds one already-SSE-formatted `"data: <json>\n\n"` frame — a
 * convenience for tests that don't care about exact chunk-boundary
 * placement (see `fakeSseResponse`'s own doc comment for tests that do). */
function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function streamChunkPayload(content: string | null, usage?: { prompt_tokens?: number; completion_tokens?: number }) {
  return { choices: [{ delta: { content } }], ...(usage !== undefined ? { usage } : {}) };
}

/** A fake `Response` whose `.body` is a minimal `getReader()`-compatible
 * stream that yields each element of `reads` as one underlying
 * `read()` call, in order, then signals `done`. Each element is fed to
 * `feihoa.ts`'s SSE parser EXACTLY as given — deliberately NOT required to
 * be one complete "data: ...\n\n" frame per element, so a test can choose to
 * split a single logical frame across two elements/reads (proving the
 * parser buffers partial lines across reads) just as easily as it can pass
 * one element per frame. */
function fakeSseResponse(reads: string[], opts?: { status?: number; statusText?: string }): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const status = opts?.status ?? 200;
  const body = {
    getReader: () => ({
      read: (): Promise<FakeReadResult> => {
        if (index >= reads.length) {
          return Promise.resolve({ done: true, value: undefined });
        }
        const chunk = encoder.encode(reads[index]!);
        index += 1;
        return Promise.resolve({ done: false, value: chunk });
      },
    }),
  } as unknown as ReadableStream<Uint8Array>;

  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: opts?.statusText ?? "OK",
    headers: { get: () => null },
    body,
  } as unknown as Response;
}

const BASE_CONFIG: FeihoaConfig = {
  apiKey: "test-key",
  baseUrl: "https://api.feihoa.test/v1",
  model: "test-model",
};

function fakeSleepFn(clock?: { advance: (ms: number) => void }) {
  const calls: number[] = [];
  const sleepFn = vi.fn((ms: number) => {
    calls.push(ms);
    // Keeps a paired fakeClock() in sync with sleep duration, the same way a
    // real sleepFn keeps the real clock in sync — without this, a test
    // asserting the queue-wait ceiling against an injected `nowFn` would see
    // "no time passed" and never converge (see fakeClock()'s own comment).
    clock?.advance(ms);
    return Promise.resolve();
  });
  return { sleepFn, calls };
}

/** A deterministic, manually-advanced clock for `nowFn` injection — pairs
 * with `fakeSleepFn(clock)` so `generateRaw`'s wall-clock-based queue-wait
 * ceiling can be tested without depending on real elapsed time. Real elapsed
 * time between synchronous test steps is near-zero, so without this, a test
 * with a small `maxQueueWaitMs` and an instant-resolving `sleepFn` would
 * never see the budget actually run out — production is unaffected (the
 * real default `sleepFn`/`nowFn` pair genuinely advances together). */
function fakeClock(startMs = 0) {
  let now = startMs;
  return {
    nowFn: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function fakeMeter() {
  const adds: Array<[number, Record<string, unknown> | undefined]> = [];
  const counter = { add: vi.fn((value: number, attributes?: Record<string, unknown>) => adds.push([value, attributes])) };
  const meter = { createCounter: vi.fn(() => counter) } as unknown as Meter;
  return { meter, adds };
}

describe("FeihoaChatModel", () => {
  it("surfaces the configured base URL as .host, model id as .model, and provider as 'feihoa'", () => {
    const model = new FeihoaChatModel(BASE_CONFIG, vi.fn<FetchLike>());
    expect(model.host).toBe("https://api.feihoa.test/v1");
    expect(model.model).toBe("test-model");
    expect(model.provider).toBe("feihoa");
  });

  it("posts an OpenAI-compatible chat-completions request with auth, idempotency headers, and stream: true, and accumulates the streamed response", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
      fakeSseResponse([sseFrame(streamChunkPayload('{"foo":"bar"}', { prompt_tokens: 12, completion_tokens: 7 }))]),
    );
    const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

    const result = await model.generateRaw("say hello", { maxTokens: 100 });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://api.feihoa.test/v1/chat/completions");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-key");
    expect(typeof headers["Idempotency-Key"]).toBe("string");
    expect(JSON.parse(init.body as string)).toEqual({
      model: "test-model",
      messages: [{ role: "user", content: "say hello" }],
      max_tokens: 100,
      stream: true,
    });
    expect(result).toEqual({
      text: '{"foo":"bar"}',
      usage: { inputTokens: 12, outputTokens: 7, cachedInputTokens: undefined },
    });
  });

  it("throws immediately with zero retries/sleeps on a non-retryable status (e.g. 401)", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeResponse({ ok: false, status: 401, statusText: "Unauthorized" }));
    const { sleepFn } = fakeSleepFn();
    const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

    await expect(model.generateRaw("hi")).rejects.toThrow("Feihoa request failed: 401 Unauthorized");

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(sleepFn).not.toHaveBeenCalled();
  });

  describe("retryable statuses (429/503/409) with Retry-After — pre-first-chunk only", () => {
    it.each([429, 503, 409])("retries a single %d with a numeric Retry-After, then succeeds", async (status) => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status, statusText: "Retry", headers: { "retry-after": "2" } }))
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn, calls } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      const result = await model.generateRaw("hi");

      expect(result.text).toBe("ok");
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(calls).toEqual([2000]); // 2 seconds -> 2000ms
    });

    // Grounded in live evidence, not documentation — Feihoa's docs don't
    // stipulate 409/concurrency-limit semantics at all. A direct curl
    // against the real account returned exactly this body shape while our
    // own server was retrying under the same Idempotency-Key.
    it("retries a 409 carrying Feihoa's real account_concurrency_limit body shape, using the default backoff (no Retry-After header on this one), then succeeds", async () => {
      const concurrencyLimitBody = JSON.stringify({
        error: {
          message: "Your current generation is still running. Please wait for it to finish before scheduling the next request.",
          type: "rate_limit_error",
          param: null,
          code: "account_concurrency_limit",
        },
      });
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status: 409, statusText: "Conflict", text: concurrencyLimitBody }))
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn, calls } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      const result = await model.generateRaw("hi");

      expect(result.text).toBe("ok");
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(calls).toEqual([5000]);
    });

    it("honors a Retry-After expressed as an HTTP-date", async () => {
      const fixedNow = new Date("2030-01-01T00:00:00.000Z").getTime();
      vi.spyOn(Date, "now").mockReturnValue(fixedNow);
      const retryAfterDate = new Date(fixedNow + 15_000).toUTCString();

      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry", headers: { "retry-after": retryAfterDate } }))
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn, calls } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      const result = await model.generateRaw("hi");

      expect(result.text).toBe("ok");
      expect(calls).toEqual([15_000]);

      vi.restoreAllMocks();
    });

    it("falls back to the 5000ms default when Retry-After is \"0\", never a zero-length wait that would defeat the queue-wait ceiling", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry", headers: { "retry-after": "0" } }))
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn, calls } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      await model.generateRaw("hi");

      expect(calls).toEqual([5000]);
    });

    it("falls back to the 5000ms default when Retry-After is missing", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry" }))
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn, calls } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      await model.generateRaw("hi");

      expect(calls).toEqual([5000]);
    });

    it("falls back to the 5000ms default when Retry-After is malformed (neither numeric seconds nor an HTTP-date)", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(
          fakeResponse({ ok: false, status: 429, statusText: "Retry", headers: { "retry-after": "not-a-valid-value" } }),
        )
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn, calls } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      await model.generateRaw("hi");

      expect(calls).toEqual([5000]);
    });
  });

  describe("retry metric", () => {
    it("increments the retry counter once per retryable response, labeled with the response status", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry", headers: { "retry-after": "1" } }))
        .mockResolvedValueOnce(fakeResponse({ ok: false, status: 503, statusText: "Retry", headers: { "retry-after": "1" } }))
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn } = fakeSleepFn();
      const { meter, adds } = fakeMeter();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn, meter);

      await model.generateRaw("hi");

      expect(adds).toEqual([
        [1, { status: "429" }],
        [1, { status: "503" }],
      ]);
    });

    it("never increments the retry counter for a non-retryable status or a successful first attempt", async () => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { meter, adds } = fakeMeter();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, undefined, meter);

      await model.generateRaw("hi");

      expect(adds).toEqual([]);
    });

    it("works without a meter (metrics are optional, never required for correctness)", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry", headers: { "retry-after": "1" } }))
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      await expect(model.generateRaw("hi")).resolves.toEqual(expect.objectContaining({ text: "ok" }));
    });
  });

  it("clamps each sleep to the remaining queue-wait budget and throws FeihoaQueueTimeoutError once the budget is exhausted", async () => {
    const config: FeihoaConfig = { ...BASE_CONFIG, maxQueueWaitMs: 10_000 };
    const fetchFn = vi
      .fn<FetchLike>()
      // First 429: Retry-After 8s, well inside the 10s budget.
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry", headers: { "retry-after": "8" } }))
      // Second 429: an enormous (possibly malicious) Retry-After — must be
      // clamped to whatever budget remains (2000ms), never slept in full.
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry", headers: { "retry-after": "999999" } }));
    const clock = fakeClock();
    const { sleepFn, calls } = fakeSleepFn(clock);
    const model = new FeihoaChatModel(config, fetchFn, sleepFn, undefined, clock.nowFn);

    let caught: unknown;
    try {
      await model.generateRaw("hi");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(FeihoaQueueTimeoutError);
    expect((caught as Error).message).toMatch(/timed out/);

    expect(calls).toEqual([8000, 2000]);
    // The critical security assertion: the second sleep was clamped to the
    // remaining budget (2000ms), never the full/huge Retry-After value.
    expect(calls[1]).toBe(2000);
    expect(calls[1]).not.toBe(999_999_000);

    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("sends the same Idempotency-Key header on every attempt within one generateRaw call, and a different key on a separate call", async () => {
    const fetchFn = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry", headers: { "retry-after": "1" } }))
      .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]))
      .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok-2"))]));
    const { sleepFn } = fakeSleepFn();
    const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

    await model.generateRaw("first call");
    await model.generateRaw("second call");

    const keyOf = (i: number) => (fetchFn.mock.calls[i]![1].headers as Record<string, string>)["Idempotency-Key"];
    const firstCallKeyAttempt1 = keyOf(0);
    const firstCallKeyAttempt2 = keyOf(1);
    const secondCallKey = keyOf(2);

    expect(firstCallKeyAttempt1).toBe(firstCallKeyAttempt2);
    expect(secondCallKey).not.toBe(firstCallKeyAttempt1);
  });

  describe("time-to-first-chunk timeout (pre-first-chunk, retryable)", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A fetch that never resolves on its own — only settles (by rejecting,
     * the way a real `fetch` does) when its `AbortSignal` fires. */
    function hungFetch() {
      return vi.fn<FetchLike>((_url, init) => {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            const abortError = new Error("The operation was aborted");
            abortError.name = "AbortError";
            reject(abortError);
          });
        });
      });
    }

    /** Hangs (needing an abort) on its first call, then resolves normally —
     * for proving a time-to-first-chunk timeout is retried, not treated as
     * an immediate hard failure. */
    function hungOnceThenFetch(finalResponse: Response) {
      let calls = 0;
      return vi.fn<FetchLike>((_url, init) => {
        calls += 1;
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              const abortError = new Error("The operation was aborted");
              abortError.name = "AbortError";
              reject(abortError);
            });
          });
        }
        return Promise.resolve(finalResponse);
      });
    }

    // Regression: a hung attempt used to propagate FeihoaRequestTimeoutError
    // straight out of generateRaw(), ending the whole call after a single
    // 30s hang and never touching maxQueueWaitMs at all — defeating the
    // entire point of a queue-wait budget for a best-effort provider that is
    // *expected* to hang or drop connections sometimes (observed live: a
    // real Feihoa call hung far past FEIHOA_REQUEST_TIMEOUT_MS with no retry
    // at all). A time-to-first-chunk timeout must be retried like any other
    // transient pre-first-chunk failure, up to the same budget.
    it("retries after a time-to-first-chunk timeout instead of failing the call outright, and succeeds on the next attempt", async () => {
      const fetchFn = hungOnceThenFetch(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn, calls } = fakeSleepFn();
      const config: FeihoaConfig = { ...BASE_CONFIG, requestTimeoutMs: 5000 };
      const model = new FeihoaChatModel(config, fetchFn, sleepFn);

      const pending = model.generateRaw("hi");
      await vi.advanceTimersByTimeAsync(5000); // trips the abort on attempt 1
      const result = await pending;

      expect(result.text).toBe("ok");
      expect(fetchFn).toHaveBeenCalledTimes(2);
      // No Retry-After header exists for a transport failure, so the same
      // default backoff used for a headerless 429/503 applies here too.
      expect(calls).toEqual([5000]);
    });

    it("falls back to DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS when requestTimeoutMs is not configured", async () => {
      const fetchFn = hungOnceThenFetch(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      const pending = model.generateRaw("hi");
      await vi.advanceTimersByTimeAsync(DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS);
      const result = await pending;

      expect(result.text).toBe("ok");
      const [, init] = fetchFn.mock.calls[0]!;
      expect(init.signal?.aborted).toBe(true);
    });

    it("gives up with FeihoaQueueTimeoutError, not FeihoaRequestTimeoutError, once repeated time-to-first-chunk timeouts exhaust the queue-wait budget", async () => {
      const fetchFn = hungFetch(); // hangs on every call — never recovers
      const { sleepFn } = fakeSleepFn();
      const config: FeihoaConfig = { ...BASE_CONFIG, requestTimeoutMs: 3000, maxQueueWaitMs: 10_000 };
      const model = new FeihoaChatModel(config, fetchFn, sleepFn);

      const pending = model.generateRaw("hi");
      const assertion = expect(pending).rejects.toBeInstanceOf(FeihoaQueueTimeoutError);
      await vi.advanceTimersByTimeAsync(3000); // attempt 1 aborts
      await vi.advanceTimersByTimeAsync(3000); // attempt 2 aborts
      await vi.advanceTimersByTimeAsync(3000); // attempt 3 aborts
      await vi.advanceTimersByTimeAsync(3000); // attempt 4 aborts
      await assertion;

      // Never resolves as the per-attempt error, even though every single
      // failure along the way was a FeihoaRequestTimeoutError — the ceiling
      // always wins once the budget is spent.
      await expect(pending).rejects.not.toBeInstanceOf(FeihoaRequestTimeoutError);
    });

    /** A fast 200 status whose BODY hangs (needs an abort) before the first
     * SSE frame ever arrives — the exact shape confirmed against the real
     * Feihoa service (`curl` showed HTTP 200 in ~0.4s, then well under 1KB
     * trickled over the next 200s with no completion). A real `fetch` ties
     * body/stream consumption to the same `AbortSignal` used for the
     * request itself, so this fake mirrors that by only settling the first
     * `reader.read()` once the captured signal aborts. */
    function fetchWithHangingStreamOnce(finalResponse: Response) {
      let calls = 0;
      return vi.fn<FetchLike>((_url, init) => {
        calls += 1;
        if (calls === 1) {
          const hangingBody = {
            getReader: () => ({
              read: () =>
                new Promise<FakeReadResult>((_resolve, reject) => {
                  init.signal?.addEventListener("abort", () => {
                    const abortError = new Error("The operation was aborted");
                    abortError.name = "AbortError";
                    reject(abortError);
                  });
                }),
            }),
          } as unknown as ReadableStream<Uint8Array>;
          const hangingResponse = {
            ok: true,
            status: 200,
            statusText: "OK",
            headers: { get: () => null },
            body: hangingBody,
          } as unknown as Response;
          return Promise.resolve(hangingResponse);
        }
        return Promise.resolve(finalResponse);
      });
    }

    // Regression for the actual root cause of a real 9-minute hang: the
    // per-attempt timer used to be cleared the moment fetch()'s promise
    // resolved (i.e. once HEADERS arrived), leaving the subsequent body read
    // completely unguarded. Feihoa can return a fast `200` and then hang or
    // trickle the body for a very long time before the FIRST chunk ever
    // arrives — this must retry exactly like any other pre-first-chunk
    // transient failure, not hang forever un-observed.
    it("retries when the stream hangs past requestTimeoutMs before any chunk arrives after a fast 200 status, and succeeds on the next attempt", async () => {
      const fetchFn = fetchWithHangingStreamOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn, calls } = fakeSleepFn();
      const config: FeihoaConfig = { ...BASE_CONFIG, requestTimeoutMs: 5000 };
      const model = new FeihoaChatModel(config, fetchFn, sleepFn);

      const pending = model.generateRaw("hi");
      await vi.advanceTimersByTimeAsync(5000); // trips the abort while awaiting the first chunk
      const result = await pending;

      expect(result.text).toBe("ok");
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(calls).toEqual([5000]);
    });

    it("gives up with FeihoaQueueTimeoutError if the stream keeps hanging before any chunk arrives and exhausts the queue-wait budget", async () => {
      const fetchFn = vi.fn<FetchLike>((_url, init) => {
        const hangingBody = {
          getReader: () => ({
            read: () =>
              new Promise<FakeReadResult>((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => {
                  const abortError = new Error("The operation was aborted");
                  abortError.name = "AbortError";
                  reject(abortError);
                });
              }),
          }),
        } as unknown as ReadableStream<Uint8Array>;
        const hangingResponse = { ok: true, status: 200, statusText: "OK", headers: { get: () => null }, body: hangingBody } as unknown as Response;
        return Promise.resolve(hangingResponse);
      });
      const { sleepFn } = fakeSleepFn();
      const config: FeihoaConfig = { ...BASE_CONFIG, requestTimeoutMs: 3000, maxQueueWaitMs: 10_000 };
      const model = new FeihoaChatModel(config, fetchFn, sleepFn);

      const pending = model.generateRaw("hi");
      const assertion = expect(pending).rejects.toBeInstanceOf(FeihoaQueueTimeoutError);
      await vi.advanceTimersByTimeAsync(3000);
      await vi.advanceTimersByTimeAsync(3000);
      await vi.advanceTimersByTimeAsync(3000);
      await vi.advanceTimersByTimeAsync(3000);
      await assertion;
    });
  });

  describe("chunk-gap timeout (post-first-chunk, terminal — no retry)", () => {
    // Deliberately NO vi.useFakeTimers()/real OS timers here (rule-testing
    // rule 6 + this exact retry-loop shape's own documented hazard: a
    // newly-scheduled timer due at the same fake-clock instant a prior
    // vi.advanceTimersByTimeAsync call is already processing did not
    // reliably flush within that same call when tried directly against this
    // file in-session). Instead, the fake `fetchFn`/stream reader directly
    // controls chunk arrival by resolving or hanging its own `read()`
    // promises, mirroring the wall-clock-ceiling describe block's own
    // technique of simulating timing from inside the mock rather than from
    // real/fake OS timers.

    /** First `read()` resolves immediately with a real content frame
     * (arms the chunk-gap axis); every subsequent `read()` returns a
     * promise that only settles (by rejecting, like a real aborted `fetch`
     * body read) once the captured `AbortSignal` fires — standing in for
     * "the chunk-gap timer eventually fires because nothing else arrives". */
    function fetchWithOneChunkThenStall(firstFrame: string) {
      return vi.fn<FetchLike>((_url, init) => {
        let calls = 0;
        const body = {
          getReader: () => ({
            read: (): Promise<FakeReadResult> => {
              calls += 1;
              if (calls === 1) {
                return Promise.resolve({ done: false, value: new TextEncoder().encode(firstFrame) });
              }
              return new Promise((_resolve, reject) => {
                init.signal?.addEventListener("abort", () => {
                  const abortError = new Error("The operation was aborted");
                  abortError.name = "AbortError";
                  reject(abortError);
                });
              });
            },
          }),
        } as unknown as ReadableStream<Uint8Array>;
        return Promise.resolve({ ok: true, status: 200, statusText: "OK", headers: { get: () => null }, body } as unknown as Response);
      });
    }

    it("throws FeihoaStreamStalledError (not FeihoaRequestTimeoutError) once a stall follows at least one real chunk, with zero retries and a message that never mentions 'timeout'", async () => {
      vi.useFakeTimers();
      try {
        const fetchFn = fetchWithOneChunkThenStall(sseFrame(streamChunkPayload("partial ")));
        const { sleepFn } = fakeSleepFn();
        const config: FeihoaConfig = { ...BASE_CONFIG, chunkGapTimeoutMs: 30_000 };
        const model = new FeihoaChatModel(config, fetchFn, sleepFn);

        const pending = model.generateRaw("hi");
        // A rejection handler attached SYNCHRONOUSLY, right after creating
        // `pending` — before any `await` — so Node never sees this
        // promise's eventual rejection as briefly "unhandled" (a handler
        // attached only after the promise has already settled produces a
        // spurious `PromiseRejectionHandledWarning`, even though the
        // rejection is fully handled by the time this test finishes).
        let caught: unknown;
        const settled = pending.catch((err: unknown) => {
          caught = err;
        });
        // Two steps, deliberately: a `0ms` advance first lets the
        // synchronous-ish setup (fetch resolving, the first chunk arriving,
        // `rearmTimer` firing) settle BEFORE the clock actually starts
        // moving, so the re-armed chunk-gap timer's due-instant lands
        // strictly inside the window the second call advances through,
        // never at the exact instant an already-in-progress
        // `advanceTimersByTimeAsync` call is processing (a newly-scheduled
        // timer due at that same instant was observed not to reliably flush
        // within that same call — see this describe block's own comment).
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(30_000); // fires the re-armed chunk-gap timer
        await settled;

        expect(caught).toBeInstanceOf(FeihoaStreamStalledError);
        expect(fetchFn).toHaveBeenCalledTimes(1); // never retried
        expect(sleepFn).not.toHaveBeenCalled(); // no waitOrThrowCeiling call at all
        expect((caught as Error).message.toLowerCase()).not.toMatch(/timeout|timed out/);
      } finally {
        vi.useRealTimers();
      }
    });

    it("increments the stream_stall_total counter once per FeihoaStreamStalledError, and never increments the retry counter for it", async () => {
      vi.useFakeTimers();
      try {
        const fetchFn = fetchWithOneChunkThenStall(sseFrame(streamChunkPayload("partial ")));
        const { sleepFn } = fakeSleepFn();
        const { meter, adds } = fakeMeter();
        const config: FeihoaConfig = { ...BASE_CONFIG, chunkGapTimeoutMs: 30_000 };
        const model = new FeihoaChatModel(config, fetchFn, sleepFn, meter);

        const pending = model.generateRaw("hi");
        // See the preceding test's comment for why the handler is attached
        // synchronously here rather than after the timer advances.
        let caught: unknown;
        const settled = pending.catch((err: unknown) => {
          caught = err;
        });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(30_000);
        await settled;

        expect(caught).toBeInstanceOf(FeihoaStreamStalledError);

        // Two counters are created (retry_total, stream_stall_total); only
        // the stall counter should have recorded an `.add()` call.
        expect(adds).toEqual([[1, undefined]]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("falls back to DEFAULT_FEIHOA_CHUNK_GAP_TIMEOUT_MS when chunkGapTimeoutMs is not configured", async () => {
      vi.useFakeTimers();
      try {
        const fetchFn = fetchWithOneChunkThenStall(sseFrame(streamChunkPayload("partial ")));
        const { sleepFn } = fakeSleepFn();
        const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

        const pending = model.generateRaw("hi");
        // See the first test in this describe block for why the handler is
        // attached synchronously here rather than after the timer advances.
        let caught: unknown;
        const settled = pending.catch((err: unknown) => {
          caught = err;
        });
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(DEFAULT_FEIHOA_CHUNK_GAP_TIMEOUT_MS);
        await settled;

        expect(caught).toBeInstanceOf(FeihoaStreamStalledError);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("transport-level failures (dropped/reset connections, not an HTTP response) — pre-first-chunk only", () => {
    // Regression, reproducing a real production observation: Feihoa is a
    // best-effort service — it doesn't just rate-limit via 429/503, it also
    // drops connections mid-request. The first live call against it failed
    // with an uncaught `TypeError: terminated` (undici's "the other side
    // closed the connection") after the socket sat open for minutes,
    // bypassing the entire retry/queue-wait mechanism because only 429/503
    // *responses* were ever retried. A raw fetch rejection must be retried
    // exactly like a retryable HTTP response.
    it("retries a raw network error (e.g. a dropped connection) using the default backoff, then succeeds", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockRejectedValueOnce(new TypeError("terminated"))
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn, calls } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      const result = await model.generateRaw("hi");

      expect(result.text).toBe("ok");
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(calls).toEqual([5000]);
    });

    it("retries with the SAME Idempotency-Key after a transport-level failure", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockRejectedValueOnce(new TypeError("fetch failed"))
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      await model.generateRaw("hi");

      const keyOf = (i: number) => (fetchFn.mock.calls[i]![1].headers as Record<string, string>)["Idempotency-Key"];
      expect(keyOf(0)).toBe(keyOf(1));
    });

    it("clamps the backoff to the remaining queue-wait budget and eventually throws FeihoaQueueTimeoutError if the network never recovers", async () => {
      const config: FeihoaConfig = { ...BASE_CONFIG, maxQueueWaitMs: 8000 };
      const fetchFn = vi.fn<FetchLike>().mockRejectedValue(new TypeError("terminated"));
      const clock = fakeClock();
      const { sleepFn, calls } = fakeSleepFn(clock);
      const model = new FeihoaChatModel(config, fetchFn, sleepFn, undefined, clock.nowFn);

      let caught: unknown;
      try {
        await model.generateRaw("hi");
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FeihoaQueueTimeoutError);
      // 5000ms default backoff, then clamped to whatever's left (3000ms) —
      // never allowed to overrun the budget.
      expect(calls).toEqual([5000, 3000]);
    });

    it("labels the retry counter distinctly for a transport-level failure vs. a 429/503 response", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockRejectedValueOnce(new TypeError("terminated"))
        .mockResolvedValueOnce(fakeSseResponse([sseFrame(streamChunkPayload("ok"))]));
      const { sleepFn } = fakeSleepFn();
      const { meter, adds } = fakeMeter();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn, meter);

      await model.generateRaw("hi");

      expect(adds).toEqual([[1, { status: "transport_error", errorName: "TypeError" }]]);
    });

    it("retries ANY thrown fetchFn error the same way (not just recognized network-error shapes), but never becomes an infinite/unbounded retry loop", async () => {
      // Sanity check that the catch-and-retry block isn't accidentally
      // swallowing something like a bug in the fetch wrapper itself forever
      // — it retries up to the SAME budget as everything else, so even an
      // unrecognized/generic thrown value still hits FeihoaQueueTimeoutError
      // rather than looping forever.
      const config: FeihoaConfig = { ...BASE_CONFIG, maxQueueWaitMs: 1000 };
      const fetchFn = vi.fn<FetchLike>().mockRejectedValue(new Error("boom"));
      const clock = fakeClock();
      const { sleepFn } = fakeSleepFn(clock);
      const model = new FeihoaChatModel(config, fetchFn, sleepFn, undefined, clock.nowFn);

      await expect(model.generateRaw("hi")).rejects.toBeInstanceOf(FeihoaQueueTimeoutError);
    });
  });

  describe("SSE stream parsing", () => {
    it("succeeds on a single-frame stream", async () => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeSseResponse([sseFrame(streamChunkPayload("hello"))]));
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      const result = await model.generateRaw("hi");

      expect(result.text).toBe("hello");
    });

    it("accumulates delta.content from multiple frames, in order", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(
          fakeSseResponse([sseFrame(streamChunkPayload("Hello")), sseFrame(streamChunkPayload(", ")), sseFrame(streamChunkPayload("world!"))]),
        );
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      const result = await model.generateRaw("hi");

      expect(result.text).toBe("Hello, world!");
    });

    it("succeeds identically whether the stream ends with a literal data: [DONE] event or simply ends without one", async () => {
      const withDone = new FeihoaChatModel(
        BASE_CONFIG,
        vi.fn<FetchLike>().mockResolvedValue(fakeSseResponse([sseFrame(streamChunkPayload("hi")), "data: [DONE]\n\n"])),
      );
      const withoutDone = new FeihoaChatModel(BASE_CONFIG, vi.fn<FetchLike>().mockResolvedValue(fakeSseResponse([sseFrame(streamChunkPayload("hi"))])));

      const [withDoneResult, withoutDoneResult] = await Promise.all([withDone.generateRaw("hi"), withoutDone.generateRaw("hi")]);

      expect(withDoneResult.text).toBe("hi");
      expect(withoutDoneResult.text).toBe("hi");
    });

    it("ignores an SSE comment/keep-alive line interleaved between data frames", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(fakeSseResponse([sseFrame(streamChunkPayload("Hello")), ": keep-alive\n\n", sseFrame(streamChunkPayload(" world"))]));
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      const result = await model.generateRaw("hi");

      expect(result.text).toBe("Hello world");
    });

    it("surfaces the malformed-response error (status + byte length only) for a non-JSON SSE data frame", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(fakeSseResponse([sseFrame(streamChunkPayload("Hello")), "data: {not-valid-json\n\n"]));
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      let caught: unknown;
      try {
        await model.generateRaw("hi");
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain("status 200");
      expect(message).toMatch(/\d+ bytes/);
      expect(message).not.toContain("not-valid-json");
      // A cleanly-read-but-malformed frame is a real error, not a transient
      // disruption — must NOT be retried.
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it("buffers a frame split across two underlying stream reads (a chunk boundary landing mid-line)", async () => {
      const full = sseFrame(streamChunkPayload("split across reads"));
      const splitPoint = Math.floor(full.length / 2);
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeSseResponse([full.slice(0, splitPoint), full.slice(splitPoint)]));
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      const result = await model.generateRaw("hi");

      expect(result.text).toBe("split across reads");
    });

    it("throws the malformed-response error, rather than hanging, when the stream never delivers real SSE framing (a single non-chunked JSON blob body)", async () => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeSseResponse(['{"choices":[{"message":{"content":"hi"}}]}']));
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      await expect(model.generateRaw("hi")).rejects.toThrow("response body was not a chat-completion stream");
    });

    it("throws the oversized-response error when accumulated stream content exceeds MAX_ACCUMULATED_BYTES", async () => {
      const oversizedChunk = "x".repeat(MAX_ACCUMULATED_BYTES + 1);
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeSseResponse([oversizedChunk]));
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      let caught: unknown;
      try {
        await model.generateRaw("hi");
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain("maximum accumulated size");
      expect(message).not.toContain(oversizedChunk);
      expect(fetchFn).toHaveBeenCalledTimes(1); // not retried
    });

    it("extracts usage from the final chunk", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(
          fakeSseResponse([sseFrame(streamChunkPayload("hi")), sseFrame(streamChunkPayload(null, { prompt_tokens: 10, completion_tokens: 5 }))]),
        );
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      const result = await model.generateRaw("hi");

      expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedInputTokens: undefined });
    });

    it("extracts usage from the first chunk", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(
          fakeSseResponse([sseFrame(streamChunkPayload("hi", { prompt_tokens: 10, completion_tokens: 5 })), sseFrame(streamChunkPayload(" there"))]),
        );
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      const result = await model.generateRaw("hi");

      expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedInputTokens: undefined });
    });

    // Code-review regression carried over from the old single-shot
    // isChatCompletionResponse guard: a non-string/non-null `delta.content`
    // (e.g. a number) must not silently survive into `text` untouched,
    // since it isn't nullish and would otherwise leak a non-string value
    // into RawCompletion's `text: string` contract.
    it("throws a malformed-response error when delta.content is a non-string, non-null value", async () => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeSseResponse(["data: " + JSON.stringify({ choices: [{ delta: { content: 42 } }] }) + "\n\n"]));
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      await expect(model.generateRaw("hi")).rejects.toThrow("malformed SSE data frame");
    });

    it("defaults token counts to zero (never null) when no frame ever carries usage", async () => {
      const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeSseResponse([sseFrame(streamChunkPayload("hi"))]));
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      const result = await model.generateRaw("hi");

      expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined });
    });
  });

  describe("wall-clock queue-wait ceiling (bounds every pre-first-chunk attempt's own duration, not just backoff sleeps)", () => {
    // No real or fake OS timers involved here (rule-testing rule 6) — each
    // attempt's simulated duration is applied directly to a fake clock right
    // before the mocked fetchFn settles, and backoff sleeps resolve
    // instantly via the same clock-paired fakeSleepFn. Fully deterministic.

    // The core regression this whole rewrite closes: before it, the queue-
    // wait ceiling only tracked accumulated Retry-After/backoff SLEEP time.
    // Each simulated attempt below costs a fixed 4000ms regardless of how
    // much budget is actually left, deliberately NOT self-limiting —
    // proving the ceiling itself is what stops the loop, not a cooperative
    // attempt duration.
    it("bounds total wall-clock time across multiple slow attempts and terminates, even when no single attempt duration cooperates with the remaining budget", async () => {
      const config: FeihoaConfig = { ...BASE_CONFIG, requestTimeoutMs: 4000, maxQueueWaitMs: 10_000 };
      const clock = fakeClock();
      const { sleepFn } = fakeSleepFn(clock);
      const fetchFn = vi.fn<FetchLike>(() => {
        clock.advance(4000); // simulates this attempt taking 4000ms of real wall-clock time
        return Promise.reject(new TypeError("terminated"));
      });
      const model = new FeihoaChatModel(config, fetchFn, sleepFn, undefined, clock.nowFn);

      let caught: unknown;
      try {
        await model.generateRaw("hi");
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(FeihoaQueueTimeoutError);
      // Exactly 2 attempts (4000ms + 4000ms = 8000ms) plus one 5000ms
      // backoff between them (clamped to the 6000ms remaining after attempt
      // 1 — min(5000,6000)=5000) already totals 13000ms of simulated time,
      // past the 10000ms budget — proving the ceiling fired from attempt
      // DURATION alone crossing it, not from accumulated sleep time (only
      // one 5000ms sleep ever happened, well under the 10000ms ceiling by
      // itself). A sleep-only counter would have allowed a 3rd attempt.
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it("throws FeihoaQueueTimeoutError immediately, without starting another attempt, once a single attempt's own duration already exhausts the budget", async () => {
      const config: FeihoaConfig = { ...BASE_CONFIG, maxQueueWaitMs: 4000 };
      const clock = fakeClock();
      const { sleepFn } = fakeSleepFn(clock);
      const fetchFn = vi.fn<FetchLike>(() => {
        clock.advance(4000);
        return Promise.reject(new TypeError("terminated"));
      });
      const model = new FeihoaChatModel(config, fetchFn, sleepFn, undefined, clock.nowFn);

      await expect(model.generateRaw("hi")).rejects.toBeInstanceOf(FeihoaQueueTimeoutError);
      // The single attempt alone consumed the entire budget — no backoff
      // sleep had any room left (clamped to 0ms), so it never even reaches
      // a second attempt.
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
  });

  it("pins the new streaming-era defaults: a short time-to-first-chunk timeout, a long queue-wait ceiling, and a 30s chunk-gap default", () => {
    expect(DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_FEIHOA_MAX_QUEUE_WAIT_MS).toBe(2_100_000);
    expect(DEFAULT_FEIHOA_CHUNK_GAP_TIMEOUT_MS).toBe(30_000);
  });
});
