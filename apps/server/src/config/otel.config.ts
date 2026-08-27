// Composition-root config namespace: OTEL_* (docs/plans/plan-phase-0.md §D3, §D8).
//
// Cross-cutting, not a module namespace — owned by the composition root
// itself (`apps/server`), not by any `packages/*` module, since OTel SDK
// bootstrap happens once, before any module is wired. Reads only
// `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_SERVICE_NAME` (architecture rule 13).

export interface OtelConfig {
  /** e.g. "http://localhost:4318" — never hardcoded (architecture rule 5). */
  otlpEndpoint?: string;
  serviceName?: string;
}

export function loadOtelConfig(): OtelConfig {
  return {
    otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    serviceName: process.env.OTEL_SERVICE_NAME,
  };
}
