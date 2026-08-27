// Unit coverage for the wiki/ config loader (Phase 6 — this file did not
// exist before this phase). Pure function reading process.env, so per
// docs/rules/rule-testing.md rule 1 this needs a unit test in the same
// change as the loader itself.

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadWikiConfig } from "../config/wiki.config.js";

describe("loadWikiConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("falls back to undefined/defaults when nothing is set", () => {
    for (const name of [
      "WIKI_HTTP_PORT",
      "WIKI_RECONCILE_WINDOW",
      "WIKI_RECONCILE_MIN_PERSISTENCE",
      "WIKI_RECONCILE_JACCARD_MIN",
      "WIKI_GOLIVE_MIN_STABLE_RUNS",
      "WIKI_GOLIVE_MAX_DRIFT_PCT",
      "WIKI_RATE_LIMIT_CAPACITY",
      "WIKI_RATE_LIMIT_REFILL_PER_SEC",
      "WIKI_ANSWER_RATE_LIMIT_CAPACITY",
      "WIKI_ANSWER_RATE_LIMIT_REFILL_PER_SEC",
      "WIKI_ANSWER_SYNTHESIS_ENABLED",
      "WIKI_RENDER_P95_TARGET_MS",
      "WIKI_DEFAULT_ACCESS_LEVEL",
      "WIKI_CONFLUENCE_EXPORT_ENABLED",
      "WIKI_CONFLUENCE_EXPORT_INTERVAL_MS",
      "WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY",
      "WIKI_CONFLUENCE_EXPORT_ALLOW_PRIVATE_NETWORK",
      "CONFLUENCE_EXPORT_REQUEST_TIMEOUT_MS",
    ]) {
      vi.stubEnv(name, undefined);
    }

    expect(loadWikiConfig()).toEqual({
      port: undefined,
      reconcile: { window: undefined, minPersistence: undefined, jaccardMin: undefined },
      goLive: { minStableRuns: undefined, maxDriftPct: undefined },
      rateLimit: { capacity: undefined, refillPerSecond: undefined },
      answerRateLimit: { capacity: undefined, refillPerSecond: undefined },
      answerSynthesisEnabled: false,
      renderP95TargetMs: undefined,
      defaultAccessLevel: "internal",
      confluenceExport: {
        enabled: false,
        intervalMs: 7 * 24 * 60 * 60 * 1000,
        encryptionKey: undefined,
        allowPrivateNetwork: false,
        requestTimeoutMs: 10_000,
      },
    });
  });

  it("parses every set WIKI_* var to its typed value, own namespace only", () => {
    vi.stubEnv("WIKI_HTTP_PORT", "3200");
    vi.stubEnv("WIKI_RECONCILE_WINDOW", "45");
    vi.stubEnv("WIKI_RECONCILE_MIN_PERSISTENCE", "0.8");
    vi.stubEnv("WIKI_RECONCILE_JACCARD_MIN", "0.6");
    vi.stubEnv("WIKI_GOLIVE_MIN_STABLE_RUNS", "5");
    vi.stubEnv("WIKI_GOLIVE_MAX_DRIFT_PCT", "10");
    vi.stubEnv("WIKI_RATE_LIMIT_CAPACITY", "120");
    vi.stubEnv("WIKI_RATE_LIMIT_REFILL_PER_SEC", "20");
    vi.stubEnv("WIKI_ANSWER_RATE_LIMIT_CAPACITY", "24");
    vi.stubEnv("WIKI_ANSWER_RATE_LIMIT_REFILL_PER_SEC", "4");
    vi.stubEnv("WIKI_ANSWER_SYNTHESIS_ENABLED", "true");
    vi.stubEnv("WIKI_RENDER_P95_TARGET_MS", "2500");
    vi.stubEnv("WIKI_DEFAULT_ACCESS_LEVEL", "restricted");
    vi.stubEnv("WIKI_CONFLUENCE_EXPORT_ENABLED", "true");
    vi.stubEnv("WIKI_CONFLUENCE_EXPORT_INTERVAL_MS", "3600000");
    vi.stubEnv("WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY", Buffer.alloc(32, 7).toString("base64"));
    vi.stubEnv("WIKI_CONFLUENCE_EXPORT_ALLOW_PRIVATE_NETWORK", "true");
    vi.stubEnv("CONFLUENCE_EXPORT_REQUEST_TIMEOUT_MS", "5000");

    expect(loadWikiConfig()).toEqual({
      port: 3200,
      reconcile: { window: 45, minPersistence: 0.8, jaccardMin: 0.6 },
      goLive: { minStableRuns: 5, maxDriftPct: 10 },
      rateLimit: { capacity: 120, refillPerSecond: 20 },
      answerRateLimit: { capacity: 24, refillPerSecond: 4 },
      answerSynthesisEnabled: true,
      renderP95TargetMs: 2500,
      defaultAccessLevel: "restricted",
      confluenceExport: {
        enabled: true,
        intervalMs: 3_600_000,
        encryptionKey: Buffer.alloc(32, 7),
        allowPrivateNetwork: true,
        requestTimeoutMs: 5000,
      },
    });
  });

  describe("confluenceExport.encryptionKey", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("stays undefined when WIKI_CONFLUENCE_EXPORT_ENABLED is not set — the feature is off, no key required", () => {
      expect(loadWikiConfig().confluenceExport.encryptionKey).toBeUndefined();
    });

    it("fails fast when WIKI_CONFLUENCE_EXPORT_ENABLED is true and the key is missing", () => {
      vi.stubEnv("WIKI_CONFLUENCE_EXPORT_ENABLED", "true");
      expect(() => loadWikiConfig()).toThrow(/WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY is required/);
    });

    it("fails fast for a present-but-wrong-length key regardless of WIKI_CONFLUENCE_EXPORT_ENABLED", () => {
      vi.stubEnv("WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY", Buffer.alloc(16, 1).toString("base64"));
      expect(() => loadWikiConfig()).toThrow(/must decode \(standard base64\) to exactly 32 bytes/);
    });

    it("decodes a valid key when the feature is enabled", () => {
      vi.stubEnv("WIKI_CONFLUENCE_EXPORT_ENABLED", "true");
      vi.stubEnv("WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
      expect(loadWikiConfig().confluenceExport.encryptionKey).toEqual(Buffer.alloc(32, 9));
    });
  });

  it("treats any value other than the literal string 'true' as disabled (default-OFF kill switch)", () => {
    vi.stubEnv("WIKI_ANSWER_SYNTHESIS_ENABLED", "TRUE");
    expect(loadWikiConfig().answerSynthesisEnabled).toBe(false);

    vi.stubEnv("WIKI_ANSWER_SYNTHESIS_ENABLED", "1");
    expect(loadWikiConfig().answerSynthesisEnabled).toBe(false);
  });

  it("treats an empty WIKI_HTTP_PORT as unset — never port 0", () => {
    vi.stubEnv("WIKI_HTTP_PORT", "");

    expect(loadWikiConfig().port).toBeUndefined();
  });

  it("fails fast with a clear error for a non-numeric WIKI_HTTP_PORT", () => {
    vi.stubEnv("WIKI_HTTP_PORT", "abc");

    expect(() => loadWikiConfig()).toThrow(/WIKI_HTTP_PORT/);
  });

  it("treats a blank (set-but-empty) non-port numeric var as unset, not as 0 — regression: a bare Number('') is 0, which would silently bypass the caller's ?? DEFAULT fallback (e.g. WIKI_GOLIVE_MIN_STABLE_RUNS='' previously produced 0, bypassing the go-live stability gate's documented default)", () => {
    for (const name of [
      "WIKI_RECONCILE_WINDOW",
      "WIKI_RECONCILE_MIN_PERSISTENCE",
      "WIKI_RECONCILE_JACCARD_MIN",
      "WIKI_GOLIVE_MIN_STABLE_RUNS",
      "WIKI_GOLIVE_MAX_DRIFT_PCT",
      "WIKI_RATE_LIMIT_CAPACITY",
      "WIKI_RATE_LIMIT_REFILL_PER_SEC",
      "WIKI_ANSWER_RATE_LIMIT_CAPACITY",
      "WIKI_ANSWER_RATE_LIMIT_REFILL_PER_SEC",
      "WIKI_RENDER_P95_TARGET_MS",
    ]) {
      vi.stubEnv(name, "");
    }

    const config = loadWikiConfig();

    expect(config.reconcile.window).toBeUndefined();
    expect(config.reconcile.minPersistence).toBeUndefined();
    expect(config.reconcile.jaccardMin).toBeUndefined();
    expect(config.goLive.minStableRuns).toBeUndefined();
    expect(config.goLive.maxDriftPct).toBeUndefined();
    expect(config.rateLimit.capacity).toBeUndefined();
    expect(config.rateLimit.refillPerSecond).toBeUndefined();
    expect(config.answerRateLimit.capacity).toBeUndefined();
    expect(config.answerRateLimit.refillPerSecond).toBeUndefined();
    expect(config.renderP95TargetMs).toBeUndefined();
  });

  it("fails fast with a clear error for a non-numeric value on any of the non-port numeric vars", () => {
    vi.stubEnv("WIKI_GOLIVE_MIN_STABLE_RUNS", "not-a-number");

    expect(() => loadWikiConfig()).toThrow(/WIKI_GOLIVE_MIN_STABLE_RUNS/);
  });
});
