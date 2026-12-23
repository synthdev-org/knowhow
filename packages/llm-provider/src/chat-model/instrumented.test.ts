// Unit majority for llm-provider/ (docs/plans/plan-phase-1.md "3.
// llm-provider/" — "Tests"). Fakes at the boundary per rule-testing rule 4:
// `RawChatModel` (llm-provider/'s own domain port, faked directly) and
// `TenantResolver`/`UsageRecorder` (llm-usage/'s and tenancy/'s ports — both
// foreign to this module, so faking them here is exactly the boundary rule
// 4 describes, not "mocking a type llm-provider owns"). The real
// `RecordUsage` app use case (llm-usage/app) is constructed on top of those
// two faked ports rather than faked itself, so its real tenant-resolution
// orchestration is exercised, not bypassed.
//
// OTel assertions use real `@opentelemetry/sdk-trace-base` /
// `@opentelemetry/sdk-metrics` in-memory exporters (InMemorySpanExporter,
// InMemoryMetricExporter) — no real collector, per
// spec-llm-observability.md's "Testing plan".

import { SpanStatusCode, type Meter, type Tracer } from "@opentelemetry/api";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricData,
} from "@opentelemetry/sdk-metrics";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { RecordUsage, type LlmCallContext, type UsageEntry } from "@knowhow/llm-usage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RawChatModel, RawCompletion } from "../domain/raw-chat-model.js";
import { FeihoaQueueTimeoutError, FeihoaStreamStalledError } from "./feihoa.js";
import { InstrumentedChatModel } from "./instrumented.js";

type GenerateRawMock = ReturnType<typeof vi.fn<RawChatModel["generateRaw"]>>;

function fakeRawChatModel(): RawChatModel & { generateRaw: GenerateRawMock } {
  return {
    provider: "fake-provider",
    model: "fake-model",
    host: "fake-host",
    generateRaw: vi.fn<RawChatModel["generateRaw"]>(),
  };
}

type RecordMock = ReturnType<typeof vi.fn<(entry: UsageEntry) => Promise<void>>>;
type ResolveMock = ReturnType<typeof vi.fn<(tenantID: string) => Promise<{ ok: true; dbTarget: string | null }>>>;

/** Real `RecordUsage` (llm-usage/app), wired to faked `TenantResolver` +
 * `UsageRecorder` ports so its tenant-resolution orchestration runs for
 * real — only the two ports it depends on are faked. Both mocks resolve
 * successfully by default; individual tests override `record`
 * (`.mockRejectedValue(...)`) to exercise the failure-swallowing paths. */
function createRecordUsageHarness(): { recordUsage: RecordUsage; record: RecordMock; resolve: ResolveMock } {
  const record: RecordMock = vi.fn<(entry: UsageEntry) => Promise<void>>().mockResolvedValue(undefined);
  const resolve: ResolveMock = vi
    .fn<(tenantID: string) => Promise<{ ok: true; dbTarget: string | null }>>()
    .mockResolvedValue({ ok: true, dbTarget: null });
  const recordUsage = new RecordUsage({ resolve }, { record });
  return { recordUsage, record, resolve };
}

function createTraceHarness() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  return { tracer: provider.getTracer("llm-provider-test"), exporter };
}

function createMetricsHarness() {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 100_000 });
  const provider = new MeterProvider({ readers: [reader] });
  return {
    meter: provider.getMeter("llm-provider-test"),
    async flush() {
      await provider.forceFlush();
      return exporter.getMetrics();
    },
  };
}

function brokenTracer(): Tracer {
  return {
    startSpan: () => {
      throw new Error("span exporter is down");
    },
  } as unknown as Tracer;
}

function brokenMeter(): Meter {
  return {
    createHistogram: () => ({
      record: () => {
        throw new Error("metric exporter is down");
      },
    }),
  } as unknown as Meter;
}

const CONTEXT: LlmCallContext = { tenantId: "tenant-1", callSite: "layer1_prefix_fusion" };

function rawCompletion(text: string, usage: Partial<RawCompletion["usage"]> = {}): RawCompletion {
  return { text, usage: { inputTokens: 10, outputTokens: 5, ...usage } };
}

describe("InstrumentedChatModel", () => {
  let traceHarness: ReturnType<typeof createTraceHarness>;
  let metricsHarness: ReturnType<typeof createMetricsHarness>;

  beforeEach(() => {
    traceHarness = createTraceHarness();
    metricsHarness = createMetricsHarness();
  });

  afterEach(() => {
    // Restores any `vi.spyOn(Date, "now")` / `vi.spyOn(console, "error")`
    // spies installed by individual tests below back to their real
    // implementations, so a spy from one test can never leak into the next.
    vi.restoreAllMocks();
  });

  it("returns the parsed JSON result on a successful call", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}'));
    const { recordUsage } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    const result = await model.generateJSON<{ foo: string }>("prompt", CONTEXT);

    expect(result).toEqual({ foo: "bar" });
    expect(raw.generateRaw).toHaveBeenCalledTimes(1);
  });

  it("exposes the wrapped RawChatModel's provider/model as its own", () => {
    const raw = fakeRawChatModel();
    const { recordUsage } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    expect(model.provider).toBe("fake-provider");
    expect(model.model).toBe("fake-model");
  });

  it("records usage exactly once on success, with status success and the wrapped host", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}', { inputTokens: 12, outputTokens: 7 }));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await model.generateJSON("prompt", CONTEXT);

    expect(record).toHaveBeenCalledTimes(1);
    const entry = record.mock.calls[0]![0];
    expect(entry).toMatchObject({
      tenantId: "tenant-1",
      provider: "fake-provider",
      model: "fake-model",
      host: "fake-host",
      callSite: "layer1_prefix_fusion",
      usage: { inputTokens: 12, outputTokens: 7 },
      status: "success",
    });
    expect(entry.errorType).toBeUndefined();
    expect(typeof entry.latencyMs).toBe("number");
  });

  it("retries on malformed JSON and succeeds within the retry budget", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw
      .mockResolvedValueOnce(rawCompletion("not json", { inputTokens: 5, outputTokens: 1 }))
      .mockResolvedValueOnce(rawCompletion('{"ok":true}', { inputTokens: 6, outputTokens: 2 }));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    const result = await model.generateJSON<{ ok: boolean }>("prompt", CONTEXT);

    expect(result).toEqual({ ok: true });
    expect(raw.generateRaw).toHaveBeenCalledTimes(2);
    // recordUsage is still called exactly ONCE per generateJSON call, even
    // though the raw model was called twice internally — usage is summed
    // across attempts, never dropped, never double-recorded.
    expect(record).toHaveBeenCalledTimes(1);
    const entry = record.mock.calls[0]![0];
    expect(entry).toMatchObject({ status: "success", usage: { inputTokens: 11, outputTokens: 3 } });
    expect(entry.errorType).toBeUndefined();
  });

  it("omits cachedInputTokens from merged usage when neither attempt reports cached tokens", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw
      .mockResolvedValueOnce(rawCompletion("not json", { inputTokens: 5, outputTokens: 1 }))
      .mockResolvedValueOnce(rawCompletion('{"ok":true}', { inputTokens: 6, outputTokens: 2 }));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await model.generateJSON<{ ok: boolean }>("prompt", CONTEXT);

    expect(record.mock.calls[0]![0].usage.cachedInputTokens).toBeUndefined();
  });

  it("merges cachedInputTokens treating a missing value on the retry attempt as 0", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw
      .mockResolvedValueOnce(rawCompletion("not json", { inputTokens: 5, outputTokens: 1, cachedInputTokens: 3 }))
      .mockResolvedValueOnce(rawCompletion('{"ok":true}', { inputTokens: 6, outputTokens: 2 }));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await model.generateJSON<{ ok: boolean }>("prompt", CONTEXT);

    expect(record.mock.calls[0]![0].usage.cachedInputTokens).toBe(3);
  });

  it("merges cachedInputTokens treating a missing value on the first attempt as 0", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw
      .mockResolvedValueOnce(rawCompletion("not json", { inputTokens: 5, outputTokens: 1 }))
      .mockResolvedValueOnce(rawCompletion('{"ok":true}', { inputTokens: 6, outputTokens: 2, cachedInputTokens: 4 }));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await model.generateJSON<{ ok: boolean }>("prompt", CONTEXT);

    expect(record.mock.calls[0]![0].usage.cachedInputTokens).toBe(4);
  });

  it("sums cachedInputTokens across attempts when both report cached tokens", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw
      .mockResolvedValueOnce(rawCompletion("not json", { inputTokens: 5, outputTokens: 1, cachedInputTokens: 2 }))
      .mockResolvedValueOnce(rawCompletion('{"ok":true}', { inputTokens: 6, outputTokens: 2, cachedInputTokens: 3 }));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await model.generateJSON<{ ok: boolean }>("prompt", CONTEXT);

    expect(record.mock.calls[0]![0].usage.cachedInputTokens).toBe(5);
  });

  it("throws and records a malformed_json error after exhausting all retries", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion("still not json"));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter, {
      maxJsonRetries: 2,
    });

    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toThrow(/failed to parse model output as JSON/);

    expect(raw.generateRaw).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
    expect(record).toHaveBeenCalledTimes(1);
    const entry = record.mock.calls[0]![0];
    expect(entry).toMatchObject({ status: "error", errorType: "malformed_json" });
  });

  it("does not retry a raw provider error, and rethrows it", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockRejectedValue(new Error("connection refused"));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toThrow("connection refused");

    expect(raw.generateRaw).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    const entry = record.mock.calls[0]![0];
    expect(entry).toMatchObject({ status: "error", errorType: "provider_error" });
  });

  it("classifies a timeout-flavored provider error as errorType 'timeout'", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockRejectedValue(new Error("request timed out"));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toThrow();

    expect(record.mock.calls[0]![0].errorType).toBe("timeout");
  });

  it("classifies a FeihoaQueueTimeoutError as errorType 'timeout', not 'rate_limited' (docs/plans/plan-feihoa-indexing-provider.md Phase 3's classification claim)", async () => {
    const raw = fakeRawChatModel();
    // A real FeihoaQueueTimeoutError, thrown by a fake RawChatModel — its
    // message is what classifyProviderError inspects; this proves the
    // Phase 3 claim by actually exercising generateJSON end-to-end rather
    // than asserting the substring is present in isolation.
    raw.generateRaw.mockRejectedValue(new FeihoaQueueTimeoutError(180_000));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toBeInstanceOf(FeihoaQueueTimeoutError);

    expect(raw.generateRaw).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0].errorType).toBe("timeout");
  });

  it("classifies a FeihoaStreamStalledError as errorType 'provider_error', NOT 'timeout' (docs/plans/plan-update-feihoa.md Phase 2's classification claim — a mid-stream stall is a distinct, non-retryable outcome from a pre-first-chunk timeout)", async () => {
    const raw = fakeRawChatModel();
    // A real FeihoaStreamStalledError, thrown by a fake RawChatModel — its
    // message is what classifyProviderError inspects; this proves the
    // Phase 2 claim by actually exercising generateJSON end-to-end rather
    // than asserting the substring absence in isolation.
    raw.generateRaw.mockRejectedValue(new FeihoaStreamStalledError(30_000));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toBeInstanceOf(FeihoaStreamStalledError);

    expect(raw.generateRaw).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0].errorType).toBe("provider_error");
  });

  it("classifies a rate-limit-flavored provider error as errorType 'rate_limited'", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockRejectedValue(new Error("HTTP 429: rate limit exceeded"));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toThrow();

    expect(record.mock.calls[0]![0].errorType).toBe("rate_limited");
  });

  it("classifies a provider error mentioning only '429' (no 'rate limit' wording) as errorType 'rate_limited'", async () => {
    const raw = fakeRawChatModel();
    // Deliberately excludes the words "rate limit" and "throttl" so a
    // mutation that turns the "429"-check into an AND with the "rate
    // limit"-check (instead of OR) fails to classify this as rate_limited.
    raw.generateRaw.mockRejectedValue(new Error("HTTP 429 Too Many Requests"));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toThrow();

    expect(record.mock.calls[0]![0].errorType).toBe("rate_limited");
  });

  it("emits an OTel span with error.type 'malformed_json' (not the provider_error fallback) after exhausting JSON retries", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion("still not json"));
    const { recordUsage } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter, {
      maxJsonRetries: 0,
    });

    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toThrow();

    const spans = traceHarness.exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.status.message).toBe("malformed_json");
    expect(span.attributes["error.type"]).toBe("malformed_json");
  });

  it("records exact latencyMs computed from Date.now on a successful (single-attempt) call", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    // First call is `startedAt` at the top of the attempt loop, second is
    // the elapsed-time read right after the raw call resolves — a
    // successful single-attempt call makes exactly these two Date.now()
    // calls before latencyMs is recorded.
    nowSpy.mockReturnValueOnce(1_000).mockReturnValueOnce(1_300);
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"ok":true}'));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await model.generateJSON("prompt", CONTEXT);

    expect(record.mock.calls[0]![0].latencyMs).toBe(300);

    const [resourceMetrics] = await metricsHarness.flush();
    const duration = resourceMetrics!.scopeMetrics
      .flatMap((scope) => scope.metrics)
      .find((metric) => metric.descriptor.name === "gen_ai.client.operation.duration");
    // Duration is recorded in seconds (latencyMs / 1000), never milliseconds.
    expect(duration!.dataPoints[0]!.value).toMatchObject({ sum: 300 / 1000 });
  });

  it("records exact latencyMs computed from Date.now when the raw call throws", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValueOnce(2_000).mockReturnValueOnce(2_450);
    const raw = fakeRawChatModel();
    raw.generateRaw.mockRejectedValue(new Error("connection refused"));
    const { recordUsage, record } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toThrow("connection refused");

    expect(record.mock.calls[0]![0].latencyMs).toBe(450);
  });

  it("logs the exact failure message and error object when recordUsage.execute throws", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}'));
    const { recordUsage, record } = createRecordUsageHarness();
    const recordError = new Error("db is down");
    record.mockRejectedValue(recordError);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await model.generateJSON("prompt", CONTEXT);

    expect(errorSpy).toHaveBeenCalledWith("llm-provider: failed to record llm usage", recordError);
  });

  it("logs the exact failure message and error object when the tracer/meter throws", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}'));
    const { recordUsage } = createRecordUsageHarness();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const model = new InstrumentedChatModel(raw, recordUsage, brokenTracer(), metricsHarness.meter);

    await model.generateJSON("prompt", CONTEXT);

    expect(errorSpy).toHaveBeenCalledWith("llm-provider: failed to emit OTel span/metrics", expect.any(Error));
    expect((errorSpy.mock.calls[0]![1] as Error).message).toBe("span exporter is down");
  });

  it("does not let a throwing RecordUsage propagate past the decorator on a successful call", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}'));
    const { recordUsage, record } = createRecordUsageHarness();
    record.mockRejectedValue(new Error("db is down"));
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await expect(model.generateJSON("prompt", CONTEXT)).resolves.toEqual({ foo: "bar" });
  });

  it("does not let a throwing RecordUsage mask the original error on a failed call", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockRejectedValue(new Error("connection refused"));
    const { recordUsage, record } = createRecordUsageHarness();
    record.mockRejectedValue(new Error("db is down"));
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    // The generation failure surfaces, not the usage-recording failure.
    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toThrow("connection refused");
  });

  it("emits an OTel span with gen_ai attributes and Ok status on success", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}', { inputTokens: 12, outputTokens: 7 }));
    const { recordUsage } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await model.generateJSON("prompt", CONTEXT);

    const spans = traceHarness.exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.name).toBe("gen_ai.chat");
    expect(span.attributes).toMatchObject({
      "gen_ai.system": "fake-provider",
      "gen_ai.request.model": "fake-model",
      "server.address": "fake-host",
      "gen_ai.usage.input_tokens": 12,
      "gen_ai.usage.output_tokens": 7,
      "knowhow.tenant_id": "tenant-1",
      "knowhow.call_site": "layer1_prefix_fusion",
    });
    expect(span.status.code).toBe(SpanStatusCode.OK);
  });

  it("omits knowhow.llm_scope from the span when scopeLabel is not configured", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}'));
    const { recordUsage } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await model.generateJSON("prompt", CONTEXT);

    const span = traceHarness.exporter.getFinishedSpans()[0]!;
    expect(span.attributes["knowhow.llm_scope"]).toBeUndefined();
  });

  it("tags the span and both metrics with knowhow.llm_scope when scopeLabel is configured (ADR 0008 — distinguishing a general vs. indexing-scoped instance)", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}', { inputTokens: 12, outputTokens: 7 }));
    const { recordUsage } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter, {
      scopeLabel: "indexing",
    });

    await model.generateJSON("prompt", CONTEXT);

    const span = traceHarness.exporter.getFinishedSpans()[0]!;
    expect(span.attributes["knowhow.llm_scope"]).toBe("indexing");

    const [resourceMetrics] = await metricsHarness.flush();
    const metricsByName = new Map<string, MetricData>();
    for (const scope of resourceMetrics!.scopeMetrics) {
      for (const metric of scope.metrics) {
        metricsByName.set(metric.descriptor.name, metric);
      }
    }
    const tokenUsage = metricsByName.get("gen_ai.client.token.usage")!;
    for (const point of tokenUsage.dataPoints) {
      expect(point.attributes["knowhow.llm_scope"]).toBe("indexing");
    }
    const duration = metricsByName.get("gen_ai.client.operation.duration")!;
    expect(duration.dataPoints[0]!.attributes["knowhow.llm_scope"]).toBe("indexing");
  });

  it("emits an OTel span with Error status and error.type set on failure", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockRejectedValue(new Error("boom"));
    const { recordUsage } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await expect(model.generateJSON("prompt", CONTEXT)).rejects.toThrow();

    const spans = traceHarness.exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.status.message).toBe("provider_error");
    expect(span.attributes["error.type"]).toBe("provider_error");
  });

  it("records gen_ai.client.token.usage (input + output) and gen_ai.client.operation.duration", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}', { inputTokens: 12, outputTokens: 7 }));
    const { recordUsage } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, metricsHarness.meter);

    await model.generateJSON("prompt", CONTEXT);
    const [resourceMetrics] = await metricsHarness.flush();

    const metricsByName = new Map<string, MetricData>();
    for (const scope of resourceMetrics!.scopeMetrics) {
      for (const metric of scope.metrics) {
        metricsByName.set(metric.descriptor.name, metric);
      }
    }

    const tokenUsage = metricsByName.get("gen_ai.client.token.usage");
    expect(tokenUsage).toBeDefined();
    // Instrument metadata per spec-llm-observability.md's "OTel emission"
    // table — the exact description/unit text is part of the observable
    // OTel semantic-convention contract, not an implementation detail.
    expect(tokenUsage!.descriptor.description).toBe("Number of tokens used per GenAI client operation.");
    expect(tokenUsage!.descriptor.unit).toBe("{token}");
    // Recorded twice per call — once per gen_ai.token.type ('input'/'output').
    expect(tokenUsage!.dataPoints).toHaveLength(2);
    const tokenTypes = tokenUsage!.dataPoints.map((point) => point.attributes["gen_ai.token.type"]).sort();
    expect(tokenTypes).toEqual(["input", "output"]);
    for (const point of tokenUsage!.dataPoints) {
      expect(point.attributes).toMatchObject({
        "gen_ai.system": "fake-provider",
        "gen_ai.request.model": "fake-model",
        "knowhow.tenant_id": "tenant-1",
        "knowhow.call_site": "layer1_prefix_fusion",
      });
    }

    const duration = metricsByName.get("gen_ai.client.operation.duration");
    expect(duration).toBeDefined();
    expect(duration!.descriptor.description).toBe("Duration of GenAI client operations.");
    expect(duration!.descriptor.unit).toBe("s");
    expect(duration!.dataPoints).toHaveLength(1);
    expect(duration!.dataPoints[0]!.attributes).toMatchObject({
      "gen_ai.system": "fake-provider",
      "gen_ai.request.model": "fake-model",
      "knowhow.tenant_id": "tenant-1",
      "knowhow.call_site": "layer1_prefix_fusion",
    });
  });

  it("does not propagate a broken span exporter/tracer", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}'));
    const { recordUsage } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, brokenTracer(), metricsHarness.meter);

    await expect(model.generateJSON("prompt", CONTEXT)).resolves.toEqual({ foo: "bar" });
  });

  it("does not propagate a broken metrics exporter/meter", async () => {
    const raw = fakeRawChatModel();
    raw.generateRaw.mockResolvedValue(rawCompletion('{"foo":"bar"}'));
    const { recordUsage } = createRecordUsageHarness();
    const model = new InstrumentedChatModel(raw, recordUsage, traceHarness.tracer, brokenMeter());

    await expect(model.generateJSON("prompt", CONTEXT)).resolves.toEqual({ foo: "bar" });
  });
});
