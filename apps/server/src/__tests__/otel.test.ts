// Phase 0 D8 (docs/plans/plan-phase-0.md §D8) — unit coverage for the OTel
// SDK bootstrap stub. `@opentelemetry/sdk-node`'s `NodeSDK` is a third-party
// SDK — exactly the port/SDK boundary docs/rules/rule-testing.md rule 4 says
// is fine to mock, so no real exporter/collector connection is ever made
// here. `otel.ts` holds `sdk` in module-level state, so each test resets the
// module registry and re-imports fresh to start from a clean slate rather
// than leaking state between tests.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_ENV = { ...process.env };

/** Mocked `NodeSDK`: records construction/`.start()`/`.shutdown()` calls without touching the network. */
const startMock = vi.fn();
const shutdownMock = vi.fn().mockResolvedValue(undefined);
const NodeSDKMock = vi.fn().mockImplementation(function NodeSDK() {
  return {
    start: startMock,
    shutdown: shutdownMock,
  };
});

vi.mock("@opentelemetry/sdk-node", () => ({
  NodeSDK: NodeSDKMock,
}));

beforeEach(() => {
  vi.resetModules();
  NodeSDKMock.mockClear();
  startMock.mockClear();
  shutdownMock.mockClear();
  process.env = { ...ORIGINAL_ENV };
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete process.env.OTEL_SERVICE_NAME;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("initOtel", () => {
  it("stays inert and never constructs a NodeSDK when no OTLP endpoint is configured", async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

    const { initOtel } = await import("../bootstrap/otel.js");
    initOtel();

    expect(NodeSDKMock).not.toHaveBeenCalled();
    expect(startMock).not.toHaveBeenCalled();
  });

  it("constructs and starts a NodeSDK when an OTLP endpoint is configured", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";

    const { initOtel } = await import("../bootstrap/otel.js");
    initOtel();

    expect(NodeSDKMock).toHaveBeenCalledTimes(1);
    expect(startMock).toHaveBeenCalledTimes(1);
  });
});

describe("shutdownOtel", () => {
  it("shuts down the SDK that initOtel started", async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://localhost:4318";

    const { initOtel, shutdownOtel } = await import("../bootstrap/otel.js");
    initOtel();
    await shutdownOtel();

    expect(shutdownMock).toHaveBeenCalledTimes(1);
  });

  it("does not throw when no SDK was ever started", async () => {
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

    const { initOtel, shutdownOtel } = await import("../bootstrap/otel.js");
    initOtel();

    await expect(shutdownOtel()).resolves.toBeUndefined();
    expect(shutdownMock).not.toHaveBeenCalled();
  });
});
