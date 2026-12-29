import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_LM_STUDIO_TIMEOUT_MS, LmStudioChatModel, LmStudioTimeoutError, type FetchLike } from "./lm-studio.js";

function fakeResponse(body: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    statusText: ok ? "OK" : "Internal Server Error",
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

describe("LmStudioChatModel", () => {
  it("surfaces the configured base URL as .host and model id as .model", () => {
    const model = new LmStudioChatModel({ baseUrl: "http://localhost:1234/v1", model: "local-model" });
    expect(model.host).toBe("http://localhost:1234/v1");
    expect(model.model).toBe("local-model");
    expect(model.provider).toBe("lm-studio");
  });

  it("forwards chatTemplateKwargs as chat_template_kwargs when configured", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeResponse({ choices: [{ message: { content: "{}" } }] }));
    const model = new LmStudioChatModel(
      { baseUrl: "http://localhost:1234/v1", model: "local-model", chatTemplateKwargs: { enable_thinking: false } },
      fetchFn,
    );

    await model.generateRaw("hi");

    const [, init] = fetchFn.mock.calls[0]!;
    expect(JSON.parse(init.body as string).chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it("posts an OpenAI-compatible chat-completions request and parses the response", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
      fakeResponse({
        choices: [{ message: { content: '{"foo":"bar"}' } }],
        usage: { prompt_tokens: 12, completion_tokens: 7 },
      }),
    );
    const model = new LmStudioChatModel({ baseUrl: "http://localhost:1234/v1", model: "local-model" }, fetchFn);

    const result = await model.generateRaw("say hello", { maxTokens: 100 });

    expect(fetchFn).toHaveBeenCalledWith(
      "http://localhost:1234/v1/chat/completions",
      expect.objectContaining({ method: "POST" }),
    );
    const [, init] = fetchFn.mock.calls[0]!;
    expect(JSON.parse(init.body as string)).toEqual({
      model: "local-model",
      messages: [{ role: "user", content: "say hello" }],
      max_tokens: 100,
    });
    expect(result).toEqual({
      text: '{"foo":"bar"}',
      usage: { inputTokens: 12, outputTokens: 7, cachedInputTokens: undefined },
    });
  });

  it("defaults token counts to zero (never null) when the response omits usage", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(
      fakeResponse({ choices: [{ message: { content: "hi" } }] }),
    );
    const model = new LmStudioChatModel({ baseUrl: "http://localhost:1234/v1", model: "local-model" }, fetchFn);

    const result = await model.generateRaw("hi");

    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined });
  });

  it("throws when the endpoint responds with a non-OK status", async () => {
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeResponse({}, false));
    const model = new LmStudioChatModel({ baseUrl: "http://localhost:1234/v1", model: "local-model" }, fetchFn);

    await expect(model.generateRaw("hi")).rejects.toThrow(/lm-studio request failed/);
  });

  it("throws a diagnostic error when a 200 response isn't a chat-completion shape (e.g. an unrecognized-path error body)", async () => {
    // Observed against a real LM Studio instance when `baseUrl` is missing
    // its `/v1` suffix: it answers HTTP 200 with `{"error": "..."}` instead
    // of a non-OK status, so `response.ok` alone can't catch this case.
    const fetchFn = vi.fn<FetchLike>().mockResolvedValue(fakeResponse({ error: "Unexpected endpoint or method." }));
    const model = new LmStudioChatModel({ baseUrl: "http://localhost:1234", model: "local-model" }, fetchFn);

    await expect(model.generateRaw("hi")).rejects.toThrow(/LLM_BASE_URL includes the \/v1 path/);
  });

  describe("request timeout", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** A fetch that never resolves on its own — only settles (by rejecting,
     * the way a real `fetch` does) when its `AbortSignal` fires, so these
     * tests can prove the adapter actually cancels the in-flight request
     * rather than merely racing a timer alongside it. */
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

    it("aborts a hung request at the configured timeout and surfaces the typed timeout error", async () => {
      const fetchFn = hungFetch();
      const model = new LmStudioChatModel(
        { baseUrl: "http://localhost:1234/v1", model: "local-model", timeoutMs: 5000 },
        fetchFn,
      );

      const pending = model.generateRaw("hi");
      const assertion = expect(pending).rejects.toBeInstanceOf(LmStudioTimeoutError);
      await vi.advanceTimersByTimeAsync(5000);
      await assertion;

      // The AbortController's signal was actually threaded into the fetch
      // call — not just a timer racing an untouched request.
      const [, init] = fetchFn.mock.calls[0]!;
      expect(init.signal?.aborted).toBe(true);
    });

    it("falls back to DEFAULT_LM_STUDIO_TIMEOUT_MS when timeoutMs is not configured", async () => {
      const fetchFn = hungFetch();
      const model = new LmStudioChatModel({ baseUrl: "http://localhost:1234/v1", model: "local-model" }, fetchFn);

      const pending = model.generateRaw("hi");
      const assertion = expect(pending).rejects.toThrow(new RegExp(`timed out after ${DEFAULT_LM_STUDIO_TIMEOUT_MS}ms`));
      await vi.advanceTimersByTimeAsync(DEFAULT_LM_STUDIO_TIMEOUT_MS);
      await assertion;
    });

    it("does not abort or throw for a normal response that completes under the timeout", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValue(fakeResponse({ choices: [{ message: { content: "fast reply" } }] }));
      const model = new LmStudioChatModel(
        { baseUrl: "http://localhost:1234/v1", model: "local-model", timeoutMs: 5000 },
        fetchFn,
      );

      const result = await model.generateRaw("hi");
      expect(result.text).toBe("fast reply");

      // Advancing well past the timeout afterwards must not retroactively
      // affect an already-settled, successful call.
      await vi.advanceTimersByTimeAsync(10_000);
    });
  });

  describe("concurrency gate (size-1, serializes calls against ONE shared instance)", () => {
    // apps/server/src/main.ts shares exactly one LmStudioChatModel instance
    // across indexing's three enrichment consumers (DocumentIngestService,
    // BuildRaptorTree, DetectCommunities) — RunDueSyncs' per-container/
    // per-source Promise.all fan-out plus RaptorScheduler/
    // CommunityDetectionScheduler's independent ticks mean those three can
    // genuinely fire concurrently. This proves generateRaw serializes
    // concurrent callers rather than firing them in parallel and
    // contending for the same local inference backend (see the file
    // header comment).
    it("serializes N concurrent generateRaw calls against one instance — no two requests ever overlap in flight", async () => {
      const concurrentCallCount = 5;
      let inFlight = 0;
      let maxObservedInFlight = 0;
      const callOrder: number[] = [];

      const fetchFn = vi.fn<FetchLike>(async (_url, init) => {
        inFlight += 1;
        maxObservedInFlight = Math.max(maxObservedInFlight, inFlight);
        const body = JSON.parse(init.body as string) as { messages: Array<{ content: string }> };
        const callIndex = Number(body.messages[0]!.content);
        callOrder.push(callIndex);
        // Yield the microtask/macrotask queue so a genuinely-concurrent
        // implementation would have a real chance to overlap here.
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return fakeResponse({ choices: [{ message: { content: `ok-${callIndex}` } }] });
      });
      const model = new LmStudioChatModel({ baseUrl: "http://localhost:1234/v1", model: "local-model" }, fetchFn);

      const results = await Promise.all(
        Array.from({ length: concurrentCallCount }, (_, i) => model.generateRaw(String(i))),
      );

      expect(maxObservedInFlight).toBe(1); // never more than one request in flight at once
      expect(fetchFn).toHaveBeenCalledTimes(concurrentCallCount);
      expect(callOrder).toEqual([0, 1, 2, 3, 4]); // FIFO — queued in call order
      expect(results.map((r) => r.text)).toEqual(["ok-0", "ok-1", "ok-2", "ok-3", "ok-4"]);
    });

    it("allows up to maxConcurrency requests in flight when configured", async () => {
      let inFlight = 0;
      let peak = 0;
      const fetchFn = vi.fn<FetchLike>(async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return fakeResponse({ choices: [{ message: { content: "ok" } }] });
      });
      const model = new LmStudioChatModel(
        { baseUrl: "http://localhost:1234/v1", model: "local-model", maxConcurrency: 3 },
        fetchFn,
      );

      await Promise.all(Array.from({ length: 6 }, (_, i) => model.generateRaw(String(i))));

      expect(peak).toBe(3);
    });

    it("still serializes subsequent calls after an earlier queued call fails — a failure never deadlocks the queue", async () => {
      const fetchFn = vi
        .fn<FetchLike>()
        .mockResolvedValueOnce(fakeResponse({}, false))
        .mockResolvedValueOnce(fakeResponse({ choices: [{ message: { content: "second call ok" } }] }));
      const model = new LmStudioChatModel({ baseUrl: "http://localhost:1234/v1", model: "local-model" }, fetchFn);

      const firstCall = model.generateRaw("first").catch((err: unknown) => err);
      const secondCall = model.generateRaw("second");

      const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);

      expect(firstResult).toBeInstanceOf(Error);
      expect(secondResult).toEqual(expect.objectContaining({ text: "second call ok" }));
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
  });
});
