// Phase 0 D8 (docs/plans/plan-phase-0.md §D8) — OTel SDK bootstrap stub.
//
// Initializes a single `NodeSDK` once at process boot, configured entirely
// via the standard `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_SERVICE_NAME` env
// vars (never a hardcoded collector address — spec-llm-observability.md,
// architecture rule 5). `apps/server/src/config/otel.config.ts` owns reading
// those two vars; this file only decides whether/how to start the SDK.
//
// Phase 0 is a stub: no `ChatModel`/`InstrumentedChatModel` exists yet to
// produce spans or metrics, so there is nothing real to export. Rather than
// wire an explicit exporter, this leans on `NodeSDK`'s own env-var-driven
// auto-configuration (`new NodeSDK()` with no options "uses OTEL_*
// environment variables for SDK setup" — see its own doc comment) and only
// gates whether `start()` is called at all: if no OTLP endpoint is
// configured, the SDK is never started, so it is fully inert — it must not
// default to a console/no-op exporter and silently "work" with nothing
// downstream to receive it. Phase 1's `InstrumentedChatModel` decorator is
// what obtains a real `Tracer`/`Meter` from this global SDK registration.

import { NodeSDK } from "@opentelemetry/sdk-node";

import { loadOtelConfig } from "../config/otel.config.js";

let sdk: NodeSDK | undefined;

/**
 * Start the NodeSDK if (and only if) `OTEL_EXPORTER_OTLP_ENDPOINT` is
 * configured. Must be called first in `main.ts`, before any other module is
 * imported for side effects, so every later span is captured once real spans
 * exist. Safe to call when unconfigured — it is then a deliberate no-op.
 */
export function initOtel(): void {
  const config = loadOtelConfig();

  if (!config.otlpEndpoint) {
    // No collector configured (e.g. local dev without Doppler's OTEL_* set,
    // or a CI/unit-test run). Stay fully inert rather than defaulting to a
    // console exporter or an implicit endpoint — architecture rule 5 forbids
    // hardcoding a collector address, and there is nothing to export yet
    // anyway (Phase 0 has zero instrumented call sites).
    return;
  }

  // No options passed beyond what NodeSDK itself reads from the OTEL_*
  // environment (OTEL_SERVICE_NAME, OTEL_EXPORTER_OTLP_ENDPOINT, etc.) — see
  // its constructor doc comment. This file never sets a collector address
  // itself.
  sdk = new NodeSDK();
  sdk.start();
}

/** Flush and stop the SDK, if it was started. Intended for graceful shutdown. */
export async function shutdownOtel(): Promise<void> {
  await sdk?.shutdown();
}
