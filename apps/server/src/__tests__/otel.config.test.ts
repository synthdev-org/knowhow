// Unit coverage for the composition-root OTel config loader (Phase 0 stub —
// only OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_SERVICE_NAME are surfaced today).
// Pure function reading process.env, so per docs/rules/rule-testing.md rule 1
// this needs a unit test in the same change as the loader itself.

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadOtelConfig } from "../config/otel.config.js";

describe("loadOtelConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the endpoint and service name from env when both are set", () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://localhost:4318");
    vi.stubEnv("OTEL_SERVICE_NAME", "knowhow-server");

    expect(loadOtelConfig()).toEqual({
      otlpEndpoint: "http://localhost:4318",
      serviceName: "knowhow-server",
    });
  });

  it("returns undefined for both fields when neither env var is set", () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", undefined);
    vi.stubEnv("OTEL_SERVICE_NAME", undefined);

    expect(loadOtelConfig()).toEqual({
      otlpEndpoint: undefined,
      serviceName: undefined,
    });
  });
});
