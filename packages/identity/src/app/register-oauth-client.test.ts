// Unit tests for RegisterOAuthClient's orchestration (docs/plans/plan-oidc-
// machine-credentials.md Phase 1 "Tests") against three faked ports
// (OAuthIssuerDiscoverer/OAuthTokenVerifier/OAuthClientWriter, rule-testing
// rule 4) — no real HTTP, crypto, or DB needed.

import { describe, expect, it, vi } from "vitest";

import type { RegisterOAuthClientInput } from "../domain/oauth-client.js";
import type { DiscoveryFailureReason, OAuthIssuerDiscoverer } from "../domain/oauth-issuer-discoverer.js";
import type { RegisterOutcome } from "../domain/oauth-client-registrar.js";
import type { OAuthClientWriter } from "../domain/oauth-client-writer.js";
import type { OAuthTokenVerifier, VerifiedOAuthToken } from "../domain/oauth-token-verifier.js";
import type { Counter } from "./metrics-counter.js";
import { RegisterOAuthClient } from "./register-oauth-client.js";

const INPUT: RegisterOAuthClientInput = {
  tenantId: "11111111-1111-1111-1111-111111111111",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  accessLevel: "internal",
  proofToken: "header.payload.signature",
};

function fakeDiscoverer(
  result: { ok: true } | { ok: false; reason: DiscoveryFailureReason },
): OAuthIssuerDiscoverer & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    discover: async (issuer) => {
      calls.push(issuer);
      return result;
    },
  };
}

function fakeVerifier(verified: VerifiedOAuthToken | null): OAuthTokenVerifier & { verifyCalls: number } {
  const state = { verifyCalls: 0 };
  return {
    get verifyCalls() {
      return state.verifyCalls;
    },
    decodeUnverified: () => null,
    verify: async () => {
      state.verifyCalls += 1;
      return verified;
    },
  };
}

function fakeWriter(result: RegisterOutcome): OAuthClientWriter & { insertCalls: number } {
  const state = { insertCalls: 0 };
  return {
    get insertCalls() {
      return state.insertCalls;
    },
    insert: async () => {
      state.insertCalls += 1;
      return result;
    },
  };
}

function fakeCounter(): Counter & { calls: Array<{ value: number; attributes?: Record<string, string> }> } {
  const calls: Array<{ value: number; attributes?: Record<string, string> }> = [];
  return {
    calls,
    add: (value, attributes) => {
      calls.push({ value, attributes });
    },
  };
}

describe("RegisterOAuthClient.register", () => {
  it("short-circuits on a discovery failure — never calls tokenVerifier.verify or writer.insert — and logs+counts the discovery reason", async () => {
    const discoverer = fakeDiscoverer({ ok: false, reason: "host_not_allowed" });
    const verifier = fakeVerifier({ subject: "svc-a" });
    const writer = fakeWriter({ ok: true, record: { id: "x", tenantId: INPUT.tenantId, issuer: INPUT.issuer, clientId: INPUT.clientId, accessLevel: INPUT.accessLevel, status: "active", createdAt: "t", updatedAt: "t" } });
    const counter = fakeCounter();
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const registrar = new RegisterOAuthClient(discoverer, verifier, writer, counter);
      const result = await registrar.register(INPUT);

      expect(result).toEqual({ ok: false, reason: "host_not_allowed" });
      expect(verifier.verifyCalls).toBe(0);
      expect(writer.insertCalls).toBe(0);
      expect(counter.calls).toEqual([{ value: 1, attributes: { outcome: "host_not_allowed" } }]);
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        "identity: oauth registration failed",
        expect.objectContaining({ reason: "host_not_allowed" }),
      );
    } finally {
      consoleWarnSpy.mockRestore();
    }
  });

  it("short-circuits when the proof token fails verification — never calls writer.insert — and logs+counts proof_token_invalid (PRD Decision 9)", async () => {
    const discoverer = fakeDiscoverer({ ok: true });
    const verifier = fakeVerifier(null);
    const writer = fakeWriter({ ok: true, record: { id: "x", tenantId: INPUT.tenantId, issuer: INPUT.issuer, clientId: INPUT.clientId, accessLevel: INPUT.accessLevel, status: "active", createdAt: "t", updatedAt: "t" } });
    const counter = fakeCounter();
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const registrar = new RegisterOAuthClient(discoverer, verifier, writer, counter);
      const result = await registrar.register(INPUT);

      expect(result).toEqual({ ok: false, reason: "proof_token_invalid" });
      expect(writer.insertCalls).toBe(0);
      expect(counter.calls).toEqual([{ value: 1, attributes: { outcome: "proof_token_invalid" } }]);
    } finally {
      consoleWarnSpy.mockRestore();
    }
  });

  it("passes a writer.insert conflict result through unmangled, and logs+counts conflict", async () => {
    const discoverer = fakeDiscoverer({ ok: true });
    const verifier = fakeVerifier({ subject: "svc-a" });
    const writer = fakeWriter({ ok: false, reason: "conflict" });
    const counter = fakeCounter();
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const registrar = new RegisterOAuthClient(discoverer, verifier, writer, counter);
      const result = await registrar.register(INPUT);

      expect(result).toEqual({ ok: false, reason: "conflict" });
      expect(counter.calls).toEqual([{ value: 1, attributes: { outcome: "conflict" } }]);
    } finally {
      consoleWarnSpy.mockRestore();
    }
  });

  it("on the full happy path (discovery ok -> proof token verifies -> insert succeeds), returns the created record and logs+counts success", async () => {
    const record = {
      id: "record-1",
      tenantId: INPUT.tenantId,
      issuer: INPUT.issuer,
      clientId: INPUT.clientId,
      accessLevel: INPUT.accessLevel,
      status: "active" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const discoverer = fakeDiscoverer({ ok: true });
    const verifier = fakeVerifier({ subject: "svc-a" });
    const writer = fakeWriter({ ok: true, record });
    const counter = fakeCounter();
    const consoleInfoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);

    try {
      const registrar = new RegisterOAuthClient(discoverer, verifier, writer, counter);
      const result = await registrar.register(INPUT);

      expect(result).toEqual({ ok: true, record });
      expect(counter.calls).toEqual([{ value: 1, attributes: { outcome: "success" } }]);
      expect(consoleInfoSpy).toHaveBeenCalledWith(
        "identity: oauth client registered",
        expect.objectContaining({ id: "record-1", tenantId: INPUT.tenantId }),
      );
    } finally {
      consoleInfoSpy.mockRestore();
    }
  });

  it("verifies the proof token against the SUBMITTED issuer/clientId, not a value read off the token itself", async () => {
    const discoverer = fakeDiscoverer({ ok: true });
    let verifyArgs: [string, string, string] | undefined;
    const verifier: OAuthTokenVerifier = {
      decodeUnverified: () => null,
      verify: async (token, issuer, clientId) => {
        verifyArgs = [token, issuer, clientId];
        return { subject: "svc-a" };
      },
    };
    const writer = fakeWriter({ ok: true, record: { id: "x", tenantId: INPUT.tenantId, issuer: INPUT.issuer, clientId: INPUT.clientId, accessLevel: INPUT.accessLevel, status: "active", createdAt: "t", updatedAt: "t" } });

    const registrar = new RegisterOAuthClient(discoverer, verifier, writer, fakeCounter());
    await registrar.register(INPUT);

    expect(verifyArgs).toEqual([INPUT.proofToken, INPUT.issuer, INPUT.clientId]);
  });
});
