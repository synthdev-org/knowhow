// Unit tests for connector-error.ts (spec-connectors.md "The Connector SPI"
// error contract) — the typed, constructible, throwable error connectors
// must raise, and that the runtime's retry dispatch switches on `.kind`.

import { describe, expect, it } from "vitest";

import { ConnectorError } from "./connector-error.js";

describe("ConnectorError", () => {
  it("sets name, kind, and message on construction", () => {
    const error = new ConnectorError("permanent", "malformed container key");

    expect(error.name).toBe("ConnectorError");
    expect(error.kind).toBe("permanent");
    expect(error.message).toBe("malformed container key");
  });

  it("is a real, throwable Error instance", () => {
    expect(() => {
      throw new ConnectorError("transient", "network blip");
    }).toThrow(ConnectorError);
  });

  it("leaves retryAfterSeconds undefined when no opts are given", () => {
    const error = new ConnectorError("auth", "token revoked");

    expect(error.retryAfterSeconds).toBeUndefined();
  });

  it("carries the retryAfterSeconds hint when provided", () => {
    const error = new ConnectorError("rate_limited", "too many requests", {
      retryAfterSeconds: 30,
    });

    expect(error.retryAfterSeconds).toBe(30);
  });

  it("keeps a retryAfterSeconds of 0 rather than treating it as absent", () => {
    const error = new ConnectorError("rate_limited", "back off immediately", {
      retryAfterSeconds: 0,
    });

    expect(error.retryAfterSeconds).toBe(0);
  });

  it("leaves the underlying Error.cause unset when no opts are given", () => {
    const error = new ConnectorError("transient", "network blip");

    expect(error.cause).toBeUndefined();
  });

  it("leaves the underlying Error.cause unset when opts are given without a cause", () => {
    const error = new ConnectorError("rate_limited", "too many requests", {
      retryAfterSeconds: 30,
    });

    expect(error.cause).toBeUndefined();
  });

  it("wires opts.cause through to the underlying Error.cause", () => {
    const underlying = new Error("ECONNRESET");

    const error = new ConnectorError("transient", "network blip", { cause: underlying });

    expect(error.cause).toBe(underlying);
  });
});
