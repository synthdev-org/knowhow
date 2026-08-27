// Unit coverage for connectors/webhook's config loader
// (plan-deliver-webhook-connector.md Phase 4). Pure function reading
// process.env, so per docs/rules/rule-testing.md rule 1 this needs a unit
// test in the same change as the loader itself. Mirrors
// accounts.config.test.ts's structure, including its kill-switch describe
// block shape.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadConnectorsWebhookConfig } from "../config/connectors-webhook.config.js";

/** A valid 32-byte AES-256-GCM key, standard base64 — mirrors
 *  accounts.config.test.ts's own `VALID_OIDC_KEY` convention. Every test
 *  below that doesn't specifically exercise the encryption-key validation
 *  itself stubs this, since `CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY` is
 *  now unconditionally required at load time (plan-webhook-completion.md
 *  Phase 2) — see the dedicated
 *  "CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY" describe block below for the
 *  missing/malformed-key coverage. */
const VALID_SIGNING_KEY = Buffer.alloc(32, 9).toString("base64");

describe("loadConnectorsWebhookConfig", () => {
  beforeEach(() => {
    vi.stubEnv("CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY", VALID_SIGNING_KEY);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("falls back to defaults when nothing is set (given a valid signing key — required unconditionally)", () => {
    for (const name of [
      "CONNECTORS_WEBHOOK_HTTP_PORT",
      "CONNECTORS_WEBHOOK_ENABLED",
      "CONNECTORS_WEBHOOK_RATE_LIMIT_CAPACITY",
      "CONNECTORS_WEBHOOK_RATE_LIMIT_REFILL_PER_SEC",
      "CONNECTORS_WEBHOOK_BODY_SIZE_CAP_BYTES",
      "CONNECTORS_WEBHOOK_BATCH_ENABLED",
      "CONNECTORS_WEBHOOK_BATCH_MAX_ITEMS",
      "CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED",
      "CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS",
    ]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY", VALID_SIGNING_KEY);

    expect(loadConnectorsWebhookConfig()).toEqual({
      port: undefined,
      enabled: true,
      rateLimit: { capacity: 120, refillPerSecond: 1 },
      bodySizeCapBytes: 1_048_576,
      batch: { enabled: true, maxItems: 100 },
      signingEncryptionKey: Buffer.from(VALID_SIGNING_KEY, "base64"),
      manifestReconciliation: { enabled: true },
      manifest: { maxItems: 5_000 },
    });
  });

  it("parses every set CONNECTORS_WEBHOOK_* var to its typed value, own namespace only", () => {
    vi.stubEnv("CONNECTORS_WEBHOOK_HTTP_PORT", "3600");
    vi.stubEnv("CONNECTORS_WEBHOOK_ENABLED", "true");
    vi.stubEnv("CONNECTORS_WEBHOOK_RATE_LIMIT_CAPACITY", "240");
    vi.stubEnv("CONNECTORS_WEBHOOK_RATE_LIMIT_REFILL_PER_SEC", "2");
    vi.stubEnv("CONNECTORS_WEBHOOK_BODY_SIZE_CAP_BYTES", "2097152");
    vi.stubEnv("CONNECTORS_WEBHOOK_BATCH_ENABLED", "true");
    vi.stubEnv("CONNECTORS_WEBHOOK_BATCH_MAX_ITEMS", "50");
    vi.stubEnv("CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY", VALID_SIGNING_KEY);
    vi.stubEnv("CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED", "true");
    vi.stubEnv("CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS", "2500");

    expect(loadConnectorsWebhookConfig()).toEqual({
      port: 3600,
      enabled: true,
      rateLimit: { capacity: 240, refillPerSecond: 2 },
      bodySizeCapBytes: 2_097_152,
      batch: { enabled: true, maxItems: 50 },
      signingEncryptionKey: Buffer.from(VALID_SIGNING_KEY, "base64"),
      manifestReconciliation: { enabled: true },
      manifest: { maxItems: 2_500 },
    });
  });

  it("treats an empty CONNECTORS_WEBHOOK_HTTP_PORT as unset — never port 0", () => {
    vi.stubEnv("CONNECTORS_WEBHOOK_HTTP_PORT", "");

    expect(loadConnectorsWebhookConfig().port).toBeUndefined();
  });

  it("fails fast with a clear error for a non-numeric CONNECTORS_WEBHOOK_HTTP_PORT", () => {
    vi.stubEnv("CONNECTORS_WEBHOOK_HTTP_PORT", "abc");

    expect(() => loadConnectorsWebhookConfig()).toThrow(/CONNECTORS_WEBHOOK_HTTP_PORT/);
  });

  it("fails fast with a clear error for a non-numeric CONNECTORS_WEBHOOK_RATE_LIMIT_CAPACITY", () => {
    vi.stubEnv("CONNECTORS_WEBHOOK_RATE_LIMIT_CAPACITY", "abc");

    expect(() => loadConnectorsWebhookConfig()).toThrow(/CONNECTORS_WEBHOOK_RATE_LIMIT_CAPACITY/);
  });

  describe("CONNECTORS_WEBHOOK_ENABLED (kill switch — only the literal 'false' disables)", () => {
    it('disables only when set to exactly "false"', () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_ENABLED", "false");

      expect(loadConnectorsWebhookConfig().enabled).toBe(false);
    });

    it("stays enabled for a typo'd value — a misconfigured flag must never silently disable the receiver", () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_ENABLED", "flase");

      expect(loadConnectorsWebhookConfig().enabled).toBe(true);
    });

    it('stays enabled for "0" — only the literal string "false" counts', () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_ENABLED", "0");

      expect(loadConnectorsWebhookConfig().enabled).toBe(true);
    });

    it("stays enabled when unset", () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_ENABLED", undefined);

      expect(loadConnectorsWebhookConfig().enabled).toBe(true);
    });
  });

  // plan-webhook-completion.md Phase 3 — the config key is added here (this
  // is what it gates), even though nothing in this phase reads it yet
  // (Phase 4 registers DeliverManifestReconciliations' scheduler tick
  // behind it).
  describe("CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED (kill switch — only the literal 'false' disables)", () => {
    it('disables only when set to exactly "false"', () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED", "false");

      expect(loadConnectorsWebhookConfig().manifestReconciliation.enabled).toBe(false);
    });

    it("stays enabled for a typo'd value — a misconfigured flag must never silently disable the drain loop", () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED", "flase");

      expect(loadConnectorsWebhookConfig().manifestReconciliation.enabled).toBe(true);
    });

    it("stays enabled when unset", () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED", undefined);

      expect(loadConnectorsWebhookConfig().manifestReconciliation.enabled).toBe(true);
    });
  });

  // plan-webhook-completion.md Phase 4 — the manifest's own item-count cap,
  // deliberately separate from batch.maxItems.
  describe("CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS", () => {
    it("defaults to 5000 when unset", () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS", undefined);

      expect(loadConnectorsWebhookConfig().manifest.maxItems).toBe(5_000);
    });

    it("parses a set value", () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS", "1000");

      expect(loadConnectorsWebhookConfig().manifest.maxItems).toBe(1_000);
    });

    it("fails fast with a clear error for a non-numeric value", () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS", "abc");

      expect(() => loadConnectorsWebhookConfig()).toThrow(/CONNECTORS_WEBHOOK_MANIFEST_MAX_ITEMS/);
    });
  });

  // plan-webhook-completion.md Phase 2.
  describe("CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY (unconditionally required — no feature flag gates it)", () => {
    it("fails fast when unset", () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY", undefined);

      expect(() => loadConnectorsWebhookConfig()).toThrow(/CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY is required/);
    });

    it("fails fast when set to an empty string", () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY", "");

      expect(() => loadConnectorsWebhookConfig()).toThrow(/CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY is required/);
    });

    it("fails fast for a key that decodes to the wrong byte length", () => {
      vi.stubEnv("CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY", Buffer.alloc(16, 1).toString("base64")); // 16 bytes, not 32

      expect(() => loadConnectorsWebhookConfig()).toThrow(/must decode \(standard base64\) to exactly 32 bytes, got 16/);
    });

    it("decodes a valid 32-byte base64 key to the expected Buffer", () => {
      const key = Buffer.alloc(32, 3);

      vi.stubEnv("CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY", key.toString("base64"));

      expect(loadConnectorsWebhookConfig().signingEncryptionKey).toEqual(key);
    });
  });
});
