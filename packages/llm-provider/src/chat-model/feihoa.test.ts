import type { Meter } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS,
  FeihoaChatModel,
  FeihoaQueueTimeoutError,
  FeihoaRequestTimeoutError,
  type FeihoaConfig,
} from "./feihoa.js";
import type { FetchLike } from "./lm-studio.js";

function fakeResponse(opts: {
  ok?: boolean;
  status?: number;
  statusText?: string;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
}): Response {
  const status = opts.status ?? (opts.ok === false ? 500 : 200);
  const ok = opts.ok ?? (status >= 200 && status < 300);
  const bodyText = opts.text ?? JSON.stringify(opts.body ?? {});
  const headersMap = new Map(Object.entries(opts.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));

  return {
    ok,
    status,
    statusText: opts.statusText ?? (ok ? "OK" : "Error"),
    text: () => Promise.resolve(bodyText),
    headers: { get: (name: string) => headersMap.get(name.toLowerCase()) ?? null },
  } as unknown as Response;
}

function chatCompletionBody(content: string, usage?: { prompt_tokens?: number; completion_tokens?: number }) {
  return { choices: [{ message: { content } }], usage };
}

const BASE_CONFIG: FeihoaConfig = {
  apiKey: "test-key",
  baseUrl: "https://api.feihoa.test/v1",
  model: "test-model",
};

function fakeSleepFn() {
  const calls: number[] = [];
  const sleepFn = vi.fn((ms: number) => {
    calls.push(ms);
    return Promise.resolve();
  });
  return { sleepFn, calls };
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

  it("posts an OpenAI-compatible chat-completions request with auth and idempotency headers, and parses the response", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
      fakeResponse({ body: chatCompletionBody('{"foo":"bar"}', { prompt_tokens: 12, completion_tokens: 7 }) }),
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

  describe("retryable statuses (429/503) with Retry-After", () => {
    it.each([429, 503])("retries a single %d with a numeric Retry-After, then succeeds", async (status) => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status, statusText: "Retry", headers: { "retry-after": "2" } }))
        .mockResolvedValueOnce(fakeResponse({ body: chatCompletionBody("ok") }));
      const { sleepFn, calls } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      const result = await model.generateRaw("hi");

      expect(result.text).toBe("ok");
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(calls).toEqual([2000]); // 2 seconds -> 2000ms
    });

    it("honors a Retry-After expressed as an HTTP-date", async () => {
      const fixedNow = new Date("2030-01-01T00:00:00.000Z").getTime();
      vi.spyOn(Date, "now").mockReturnValue(fixedNow);
      const retryAfterDate = new Date(fixedNow + 15_000).toUTCString();

      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry", headers: { "retry-after": retryAfterDate } }))
        .mockResolvedValueOnce(fakeResponse({ body: chatCompletionBody("ok") }));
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
        .mockResolvedValueOnce(fakeResponse({ body: chatCompletionBody("ok") }));
      const { sleepFn, calls } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      await model.generateRaw("hi");

      expect(calls).toEqual([5000]);
    });

    it("falls back to the 5000ms default when Retry-After is missing", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry" }))
        .mockResolvedValueOnce(fakeResponse({ body: chatCompletionBody("ok") }));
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
        .mockResolvedValueOnce(fakeResponse({ body: chatCompletionBody("ok") }));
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
        .mockResolvedValueOnce(fakeResponse({ body: chatCompletionBody("ok") }));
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
      const fetchFn = vi.fn<FetchLike>().mockResolvedValueOnce(fakeResponse({ body: chatCompletionBody("ok") }));
      const { meter, adds } = fakeMeter();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, undefined, meter);

      await model.generateRaw("hi");

      expect(adds).toEqual([]);
    });

    it("works without a meter (metrics are optional, never required for correctness)", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({ ok: false, status: 429, statusText: "Retry", headers: { "retry-after": "1" } }))
        .mockResolvedValueOnce(fakeResponse({ body: chatCompletionBody("ok") }));
      const { sleepFn } = fakeSleepFn();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn, sleepFn);

      await expect(model.generateRaw("hi")).resolves.toEqual(
        expect.objectContaining({ text: "ok" }),
      );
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
    const { sleepFn, calls } = fakeSleepFn();
    const model = new FeihoaChatModel(config, fetchFn, sleepFn);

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
      .mockResolvedValueOnce(fakeResponse({ body: chatCompletionBody("ok") }))
      .mockResolvedValueOnce(fakeResponse({ body: chatCompletionBody("ok-2") }));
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

  describe("request timeout", () => {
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

    it("throws FeihoaRequestTimeoutError at requestTimeoutMs for a hung individual attempt, without touching the outer queue ceiling", async () => {
      const fetchFn = hungFetch();
      const config: FeihoaConfig = { ...BASE_CONFIG, requestTimeoutMs: 5000, maxQueueWaitMs: 999_000 };
      const model = new FeihoaChatModel(config, fetchFn);

      const pending = model.generateRaw("hi");
      const assertion = expect(pending).rejects.toBeInstanceOf(FeihoaRequestTimeoutError);
      await vi.advanceTimersByTimeAsync(5000);
      await assertion;

      const [, init] = fetchFn.mock.calls[0]!;
      expect(init.signal?.aborted).toBe(true);
    });

    it("falls back to DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS when requestTimeoutMs is not configured", async () => {
      const fetchFn = hungFetch();
      const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

      const pending = model.generateRaw("hi");
      const assertion = expect(pending).rejects.toThrow(new RegExp(`timed out after ${DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS}ms`));
      await vi.advanceTimersByTimeAsync(DEFAULT_FEIHOA_REQUEST_TIMEOUT_MS);
      await assertion;
    });
  });

  it("throws a parse error carrying only status and body byte length — never the body's own content — for a malformed/non-chat-completion 200 response", async () => {
    const secretDocumentContent = "SECRET-TENANT-DOCUMENT-CONTENT-DO-NOT-LEAK";
    const bodyText = JSON.stringify({ error: secretDocumentContent });
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeResponse({ text: bodyText }));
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
    expect(message).toContain(`${Buffer.byteLength(bodyText, "utf8")} bytes`);
    expect(message).not.toContain(secretDocumentContent);
  });

  it("defaults token counts to zero (never null) when the response omits usage", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeResponse({ body: chatCompletionBody("hi") }));
    const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

    const result = await model.generateRaw("hi");

    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined });
  });

  // Code-review regression: an empty `choices` array used to vacuously pass
  // `isChatCompletionResponse`'s `.every()` check, silently degrading to
  // `text: ""` instead of surfacing a malformed-response error.
  it("throws a malformed-response error for a 200 response with an empty choices array, instead of silently returning text: \"\"", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeResponse({ body: { choices: [] } }));
    const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

    await expect(model.generateRaw("hi")).rejects.toThrow("response body was not a chat-completion shape");
  });

  // Code-review regression: a non-string/non-null `message.content` (e.g. a
  // number) used to survive the `?? ""` fallback untouched, since it isn't
  // nullish — leaking a non-string value into RawCompletion's `text: string`
  // contract instead of being treated as malformed.
  it("throws a malformed-response error when message.content is a non-string, non-null value", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeResponse({ body: { choices: [{ message: { content: 42 } }] } }));
    const model = new FeihoaChatModel(BASE_CONFIG, fetchFn);

    await expect(model.generateRaw("hi")).rejects.toThrow("response body was not a chat-completion shape");
  });
});
