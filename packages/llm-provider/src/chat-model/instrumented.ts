// InstrumentedChatModel — the SOLE implementer of the public `ChatModel`
// port (spec-llm-observability.md "Architecture position" / "Why a third,
// lower-level interface"; docs/plans/plan-phase-1.md "3. llm-provider/").
// This is the structural guarantee the whole spec is built around: the
// composition root always wires
// `new InstrumentedChatModel(rawAdapter, recordUsage, tracer, meter)` into
// `enrichment/`, never a raw adapter directly, so there is no wiring path
// that reaches a provider without passing through this decorator.
//
// Per call, in order (spec-llm-observability.md "Ports" pseudocode):
//   1. time raw.generateRaw(prompt, opts)
//   2. on success: parse `.text` as JSON, retrying (by re-calling
//      raw.generateRaw) on malformed output
//   3. either way (success or exhausted-retry failure): call recordUsage(...)
//      — never skipped, never conditional — and emit one OTel span + metric
//      set
//   4. return the parsed T, or rethrow
//
// Only `@opentelemetry/api` is imported here, never a backend SDK — the
// Tracer/Meter are handed in already resolved from the global NodeSDK
// `apps/server/src/bootstrap/otel.ts` starts (architecture rule 5 — this
// class does not construct its own SDK/exporter).

import type { Meter, Tracer } from "@opentelemetry/api";
import { SpanStatusCode } from "@opentelemetry/api";
import type { LlmCallContext, RecordUsage, RecordUsageInput, TokenUsage } from "@knowhow/llm-usage";

import type { ChatModel } from "../domain/chat-model.js";
import type { RawChatModel, RawCompletion } from "../domain/raw-chat-model.js";
import { parseJsonDefensively } from "./json-parsing.js";

type ErrorType = NonNullable<RecordUsageInput["errorType"]>;
type CallStatus = RecordUsageInput["status"];

export interface InstrumentedChatModelOptions {
  /**
   * Extra attempts after the first, retried ONLY on malformed-JSON output
   * (spec-llm-observability.md: "retry-on-malformed output" —
   * `enrichment/`'s previous "parse defensively, retry on malformed output"
   * responsibility now lives here, not in `Enricher`). A raw provider
   * error (network/timeout/rate-limit) is never retried at this layer —
   * that is a distinct, terminal failure mode
   * (`errorType: 'timeout' | 'rate_limited' | 'provider_error'`), separate
   * from `'malformed_json'`.
   *
   * JUDGMENT CALL: neither spec-llm-observability.md nor spec-indexing.md
   * fixes an exact retry count for malformed JSON. Default 2 (3 attempts
   * total) balances giving the model a fair chance to self-correct against
   * not silently multiplying latency/cost on a prompt that will never
   * produce valid JSON.
   */
  maxJsonRetries?: number;

  /**
   * Distinguishes which composition-root call site constructed this
   * instance (e.g. `"general"` vs `"indexing"`, ADR 0008) when more than one
   * `InstrumentedChatModel` is wired up side by side. Attached as
   * `knowhow.llm_scope` on every span/histogram this instance emits, so the
   * two are distinguishable in telemetry queries — not just, as today,
   * inferable after the fact from the `llm-usage` ledger's `callSite` +
   * `provider`/`model` combination. Omitted entirely from attributes when
   * unset, matching every other instance that never opts in.
   */
  scopeLabel?: string;
}

const DEFAULT_MAX_JSON_RETRIES = 2;

const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0 };

function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const cachedInputTokens =
    a.cachedInputTokens !== undefined || b.cachedInputTokens !== undefined
      ? (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0)
      : undefined;
  return { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, cachedInputTokens };
}

/**
 * Classifies a thrown `RawChatModel.generateRaw` error into one of the three
 * non-`malformed_json` `errorType` buckets `llm-usage/domain`'s `UsageEntry`
 * defines. JUDGMENT CALL: `RawChatModel` has no typed error taxonomy of its
 * own (spec-llm-observability.md doesn't define one), so this is a
 * best-effort heuristic over the thrown error's message — good enough to
 * populate a queryable bucket without inventing a cross-provider error type
 * hierarchy that no spec asks for. Defaults to `'provider_error'`, the
 * catch-all.
 */
function classifyProviderError(error: unknown): ErrorType {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (message.includes("timeout") || message.includes("timed out")) return "timeout";
  if (message.includes("rate limit") || message.includes("429") || message.includes("throttl")) {
    return "rate_limited";
  }
  return "provider_error";
}

export class InstrumentedChatModel implements ChatModel {
  readonly provider: string;
  readonly model: string;

  private readonly maxAttempts: number;
  private readonly scopeLabel: string | undefined;
  private readonly tokenUsageHistogram: ReturnType<Meter["createHistogram"]>;
  private readonly operationDurationHistogram: ReturnType<Meter["createHistogram"]>;

  constructor(
    private readonly raw: RawChatModel,
    private readonly recordUsage: RecordUsage,
    private readonly tracer: Tracer,
    meter: Meter,
    options: InstrumentedChatModelOptions = {},
  ) {
    this.provider = raw.provider;
    this.model = raw.model;
    this.maxAttempts = 1 + (options.maxJsonRetries ?? DEFAULT_MAX_JSON_RETRIES);
    this.scopeLabel = options.scopeLabel;

    // Instrument names/units per spec-llm-observability.md "OTel emission".
    // Created once, in the constructor (not per-call) — cheap, since OTel's
    // own SDK deduplicates repeated createHistogram calls with the same
    // name/kind, but there is no reason to pay that lookup on every call.
    this.tokenUsageHistogram = meter.createHistogram("gen_ai.client.token.usage", {
      description: "Number of tokens used per GenAI client operation.",
      unit: "{token}",
    });
    this.operationDurationHistogram = meter.createHistogram("gen_ai.client.operation.duration", {
      description: "Duration of GenAI client operations.",
      unit: "s",
    });
  }

  async generateJSON<T>(prompt: string, context: LlmCallContext, opts?: { maxTokens?: number }): Promise<T> {
    let usage: TokenUsage = ZERO_USAGE;
    let latencyMs = 0;
    let lastError: unknown;
    let errorType: ErrorType | undefined;
    let succeeded = false;
    let result: T | undefined;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const startedAt = Date.now();
      let completion: RawCompletion;

      try {
        completion = await this.raw.generateRaw(prompt, opts);
      } catch (error) {
        latencyMs += Date.now() - startedAt;
        lastError = error;
        errorType = classifyProviderError(error);
        break; // a raw provider error is terminal — not retried at this layer
      }

      latencyMs += Date.now() - startedAt;
      usage = addUsage(usage, completion.usage);

      try {
        result = parseJsonDefensively<T>(completion.text);
        succeeded = true;
        break;
      } catch (error) {
        lastError = error;
        errorType = "malformed_json";
        // fall through and retry (give the model another attempt), unless
        // this was already the last allowed attempt
      }
    }

    const status: CallStatus = succeeded ? "success" : "error";

    // Steps 3 — either way, never skipped, never conditional on success —
    // and both emissions are individually best-effort (see the two private
    // methods below): neither a broken usage recorder nor a broken exporter
    // may fail this call.
    // A success after a malformed attempt must not carry that attempt's errorType.
    if (succeeded) errorType = undefined;
    await this.safeRecordUsage(context, usage, latencyMs, status, errorType);
    this.safeEmit(context, usage, latencyMs, status, errorType);

    if (!succeeded) {
      throw lastError;
    }

    return result as T;
  }

  private async safeRecordUsage(
    context: LlmCallContext,
    usage: TokenUsage,
    latencyMs: number,
    status: CallStatus,
    errorType: ErrorType | undefined,
  ): Promise<void> {
    const entry: RecordUsageInput = {
      provider: this.provider,
      model: this.model,
      host: this.raw.host,
      callSite: context.callSite,
      usage,
      latencyMs,
      status,
      errorType,
    };

    try {
      await this.recordUsage.execute(context.tenantId, entry);
    } catch (error) {
      // A dropped usage row means one call's cost is invisible, never that
      // the generation call (or the enrichment step depending on it) failed
      // (spec-llm-observability.md "Failure handling").
      // eslint-disable-next-line no-console
      console.error("llm-provider: failed to record llm usage", error);
    }
  }

  private safeEmit(
    context: LlmCallContext,
    usage: TokenUsage,
    latencyMs: number,
    status: CallStatus,
    errorType: ErrorType | undefined,
  ): void {
    try {
      // Span attributes per spec-llm-observability.md's "OTel emission"
      // table. `knowhow.cost_usd` is deliberately OMITTED here — see
      // README note in this file's header comment / the module's report:
      // the frozen `RecordUsage.execute(): Promise<void>` return type
      // (llm-usage/app/record-usage.ts) never surfaces the computed cost
      // back to this caller, so there is no cost figure available at the
      // point this span is emitted. This is a known gap versus the spec's
      // attribute table, not an oversight — treated the same as the spec's
      // own "omitted entirely if the pricing lookup returned NULL" case,
      // since from here the cost is equally unknown.
      const span = this.tracer.startSpan("gen_ai.chat", {
        attributes: {
          "gen_ai.system": this.provider,
          "gen_ai.request.model": this.model,
          "server.address": this.raw.host,
          "gen_ai.usage.input_tokens": usage.inputTokens,
          "gen_ai.usage.output_tokens": usage.outputTokens,
          "knowhow.tenant_id": context.tenantId,
          "knowhow.call_site": context.callSite,
          ...(this.scopeLabel !== undefined ? { "knowhow.llm_scope": this.scopeLabel } : {}),
        },
      });

      if (status === "success") {
        span.setStatus({ code: SpanStatusCode.OK });
      } else {
        // "span status Error (+error_type) on failure" — error_type
        // recorded as both a span attribute and the status message so it
        // is queryable either way a backend surfaces it. `errorType` is
        // always set on this path in practice (status is only 'error' when
        // one of the two catch branches in generateJSON ran), but the
        // fallback keeps this defensible against the wider static type.
        const resolvedErrorType = errorType ?? "provider_error";
        span.setAttribute("error.type", resolvedErrorType);
        span.setStatus({ code: SpanStatusCode.ERROR, message: resolvedErrorType });
      }

      span.end();

      const sharedAttributes = {
        "gen_ai.system": this.provider,
        "gen_ai.request.model": this.model,
        "knowhow.tenant_id": context.tenantId,
        "knowhow.call_site": context.callSite,
        ...(this.scopeLabel !== undefined ? { "knowhow.llm_scope": this.scopeLabel } : {}),
      };

      this.tokenUsageHistogram.record(usage.inputTokens, {
        ...sharedAttributes,
        "gen_ai.token.type": "input",
      });
      this.tokenUsageHistogram.record(usage.outputTokens, {
        ...sharedAttributes,
        "gen_ai.token.type": "output",
      });
      this.operationDurationHistogram.record(latencyMs / 1000, sharedAttributes);
    } catch (error) {
      // Best-effort, per spec-llm-observability.md "OTel emission": a
      // broken exporter/instrumentation must never block or fail the
      // generation call.
      // eslint-disable-next-line no-console
      console.error("llm-provider: failed to emit OTel span/metrics", error);
    }
  }
}
