// Unit coverage for the connectors/ config loader (docs/rules/rule-testing.md
// rule 1 — new logic needs a unit test in the same change). Covers: the
// pre-existing `enabled` toggle (unchanged behavior), JSON parsing/validation
// fail-fast paths (unknown declared source, missing required per-instance
// defaults, a container without scopes — spec-connectors.md "Configuration"),
// duration/backfill parsing, secret-ref resolution, and the mapping helpers
// that build each connector plugin's constructor shape + connectors/runtime's
// scheduling shape.

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  loadConnectorsConfig,
  requireSkipUnchangedForNotion,
  toNotionInstanceConfigs,
  toCodeInstanceConfigs,
  toConfluenceInstanceConfigs,
  toGitHubInstanceConfigs,
  toRuntimeInstanceConfigs,
  toSlackInstanceConfigs,
  type ConnectorsConfig,
} from "../config/connectors.config.js";

describe("loadConnectorsConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("enabled toggle (unchanged from Phase 0)", () => {
    it("disables every source and returns no instances when nothing is set", () => {
      const config = loadConnectorsConfig();

      expect(config.confluence).toEqual({ enabled: false, instances: [] });
      expect(config.slack).toEqual({ enabled: false, instances: [] });
      expect(config.github).toEqual({ enabled: false, instances: [] });
      expect(config.code).toEqual({ enabled: false, instances: [] });
    });

    it("enables only confluence when CONNECTORS_CONFLUENCE_ENABLED is exactly 'true'", () => {
      vi.stubEnv("CONNECTORS_CONFLUENCE_ENABLED", "true");

      const config = loadConnectorsConfig();

      expect(config.confluence.enabled).toBe(true);
      expect(config.slack.enabled).toBe(false);
      expect(config.github.enabled).toBe(false);
      expect(config.code.enabled).toBe(false);
    });

    it("treats a non-'true' string as disabled, not just any truthy value", () => {
      vi.stubEnv("CONNECTORS_CONFLUENCE_ENABLED", "TRUE");
      vi.stubEnv("CONNECTORS_SLACK_ENABLED", "1");
      vi.stubEnv("CONNECTORS_GITHUB_ENABLED", "yes");
      vi.stubEnv("CONNECTORS_CODE_ENABLED", "false");

      const config = loadConnectorsConfig();

      expect(config.confluence.enabled).toBe(false);
      expect(config.slack.enabled).toBe(false);
      expect(config.github.enabled).toBe(false);
      expect(config.code.enabled).toBe(false);
    });

    it("enables only slack when CONNECTORS_SLACK_ENABLED is exactly 'true'", () => {
      vi.stubEnv("CONNECTORS_SLACK_ENABLED", "true");

      const config = loadConnectorsConfig();

      expect(config.slack.enabled).toBe(true);
      expect(config.confluence.enabled).toBe(false);
      expect(config.github.enabled).toBe(false);
      expect(config.code.enabled).toBe(false);
    });

    it("enables only github when CONNECTORS_GITHUB_ENABLED is exactly 'true'", () => {
      vi.stubEnv("CONNECTORS_GITHUB_ENABLED", "true");

      const config = loadConnectorsConfig();

      expect(config.github.enabled).toBe(true);
      expect(config.confluence.enabled).toBe(false);
      expect(config.slack.enabled).toBe(false);
      expect(config.code.enabled).toBe(false);
    });

    it("enables only code when CONNECTORS_CODE_ENABLED is exactly 'true'", () => {
      vi.stubEnv("CONNECTORS_CODE_ENABLED", "true");

      const config = loadConnectorsConfig();

      expect(config.code.enabled).toBe(true);
      expect(config.confluence.enabled).toBe(false);
      expect(config.slack.enabled).toBe(false);
      expect(config.github.enabled).toBe(false);
    });
  });

  describe("scheduler tick interval (connectors/runtime/'s own knob)", () => {
    it("defaults to 60000ms when unset", () => {
      expect(loadConnectorsConfig().runtime.schedulerTickIntervalMs).toBe(60_000);
    });

    it("reads CONNECTORS_RUNTIME_SCHEDULER_TICK_INTERVAL_MS when set", () => {
      vi.stubEnv("CONNECTORS_RUNTIME_SCHEDULER_TICK_INTERVAL_MS", "5000");

      expect(loadConnectorsConfig().runtime.schedulerTickIntervalMs).toBe(5000);
    });
  });

  describe("confluence instances", () => {
    it("returns no instances when the env var is unset or blank", () => {
      expect(loadConnectorsConfig().confluence.instances).toEqual([]);

      vi.stubEnv("CONNECTORS_CONFLUENCE_INSTANCES", "   ");
      expect(loadConnectorsConfig().confluence.instances).toEqual([]);
    });

    it("throws on invalid JSON", () => {
      vi.stubEnv("CONNECTORS_CONFLUENCE_INSTANCES", "{not json");

      expect(() => loadConnectorsConfig()).toThrow(/invalid JSON/);
    });

    it("throws when the parsed value is not an array", () => {
      vi.stubEnv("CONNECTORS_CONFLUENCE_INSTANCES", JSON.stringify({ key: "acme-confluence" }));

      expect(() => loadConnectorsConfig()).toThrow(/expected a JSON array/);
    });

    function validConfluenceInstance(overrides: Record<string, unknown> = {}) {
      return {
        key: "acme-confluence",
        tenant_id: "11111111-1111-1111-1111-111111111111",
        auth: { base_url: "https://acme.atlassian.net/wiki", api_token_ref: "env:ACME_CONFLUENCE_TOKEN" },
        defaults: { trust_tier: 2, sensitivity: "internal" },
        containers: [{ key: "ARCH", scopes: ["global"] }],
        ...overrides,
      };
    }

    it("parses a fully-specified instance with resolved auth + defaulted intervals", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv("CONNECTORS_CONFLUENCE_INSTANCES", JSON.stringify([validConfluenceInstance()]));

      const [instance] = loadConnectorsConfig().confluence.instances;

      expect(instance).toMatchObject({
        connectorInstance: "acme-confluence",
        tenantId: "11111111-1111-1111-1111-111111111111",
        baseUrl: "https://acme.atlassian.net/wiki",
        apiToken: "shh-secret",
        trustTier: 2,
        sensitivity: "internal",
        syncIntervalMs: 15 * 60_000,
        sweepIntervalMs: 24 * 3_600_000,
        backfillMaxPagesPerHour: 60,
      });
      expect(instance.containers).toEqual([
        { containerKey: "ARCH", scopes: ["global"], trustTier: 2, sensitivity: "internal", mode: "space", rootPageId: undefined },
      ]);
    });

    it("fails fast when the instance declares a mismatched source (unknown-source-name case)", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ source: "slack" })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/does not match/);
    });

    it("fails fast when the instance declares a completely unknown source", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ source: "smoke-signal" })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/unknown/);
    });

    it("accepts a matching declared source as a no-op", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ source: "confluence" })]),
      );

      expect(() => loadConnectorsConfig()).not.toThrow();
    });

    it("fails fast when defaults.trust_tier is missing (missing required per-instance defaults)", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { sensitivity: "internal" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/trust_tier must be 1, 2, or 3/);
    });

    it("fails fast when defaults.sensitivity is missing", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2 } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/sensitivity must be one of/);
    });

    it("fails fast on an out-of-range trust_tier", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 7, sensitivity: "internal" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/trust_tier must be 1, 2, or 3/);
    });

    it("fails fast when a container has no scopes", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ containers: [{ key: "ARCH" }] })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/scopes must be a non-empty array/);
    });

    it("defaults a container's mode to 'space' when absent (Rollout NFR — existing configs unchanged)", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv("CONNECTORS_CONFLUENCE_INSTANCES", JSON.stringify([validConfluenceInstance()]));

      const [instance] = loadConnectorsConfig().confluence.instances;

      expect(instance?.containers[0]).toMatchObject({ mode: "space", rootPageId: undefined });
    });

    it("parses an explicit mode: 'space' container identically to an omitted mode", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ containers: [{ key: "ARCH", scopes: ["global"], mode: "space" }] })]),
      );

      const [instance] = loadConnectorsConfig().confluence.instances;

      expect(instance?.containers[0]).toMatchObject({ mode: "space", rootPageId: undefined });
    });

    it("parses a mode: 'page_subtree' container with rootPageId present", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([
          validConfluenceInstance({
            containers: [{ key: "42", scopes: ["global"], mode: "page_subtree", root_page_id: "42" }],
          }),
        ]),
      );

      const [instance] = loadConnectorsConfig().confluence.instances;

      expect(instance?.containers[0]).toMatchObject({ mode: "page_subtree", rootPageId: "42" });
    });

    it("fails fast when a page_subtree container is missing root_page_id", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ containers: [{ key: "42", scopes: ["global"], mode: "page_subtree" }] })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        "CONNECTORS_CONFLUENCE_INSTANCES[0].containers[0].root_page_id: required when mode is 'page_subtree' " +
          "(a page_subtree container without a root page is a config error)",
      );
    });

    it("fails fast when a mode: 'space' container also sets root_page_id", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([
          validConfluenceInstance({ containers: [{ key: "42", scopes: ["global"], mode: "space", root_page_id: "42" }] }),
        ]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        "CONNECTORS_CONFLUENCE_INSTANCES[0].containers[0].root_page_id: only valid when mode is 'page_subtree' " +
          "(got mode 'space') — remove root_page_id or set mode to 'page_subtree'",
      );
    });

    it("fails fast when a container declares an unknown mode", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ containers: [{ key: "ARCH", scopes: ["global"], mode: "everything" }] })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/mode must be one of space, page_subtree/);
    });

    it("fails fast when a container's scopes array is empty", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ containers: [{ key: "ARCH", scopes: [] }] })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/scopes must be a non-empty array/);
    });

    it("fails fast when an instance has zero containers", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv("CONNECTORS_CONFLUENCE_INSTANCES", JSON.stringify([validConfluenceInstance({ containers: [] })]));

      expect(() => loadConnectorsConfig()).toThrow(/containers: required non-empty array/);
    });

    it("lets a container override trust_tier/sensitivity independently of scopes", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([
          validConfluenceInstance({
            containers: [
              { key: "ARCH", scopes: ["global"], trust_tier: 1 },
              { key: "PRICING", scopes: ["project:pricing"] },
            ],
          }),
        ]),
      );

      const [instance] = loadConnectorsConfig().confluence.instances;

      expect(instance.containers).toEqual([
        { containerKey: "ARCH", scopes: ["global"], trustTier: 1, sensitivity: "internal", mode: "space", rootPageId: undefined },
        { containerKey: "PRICING", scopes: ["project:pricing"], trustTier: 2, sensitivity: "internal", mode: "space", rootPageId: undefined },
      ]);
    });

    it("requires auth.base_url", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ auth: { api_token_ref: "env:ACME_CONFLUENCE_TOKEN" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/auth.base_url: required non-empty string/);
    });

    it("rejects a literal (non-'env:'-prefixed) auth ref", () => {
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([
          validConfluenceInstance({ auth: { base_url: "https://acme.atlassian.net/wiki", api_token_ref: "shh-literal-secret" } }),
        ]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/must reference a secret as "env:VAR_NAME"/);
    });

    it("fails fast when the referenced env var is not set", () => {
      vi.stubEnv("CONNECTORS_CONFLUENCE_INSTANCES", JSON.stringify([validConfluenceInstance()]));
      // ACME_CONFLUENCE_TOKEN deliberately left unset.

      expect(() => loadConnectorsConfig()).toThrow(/references env var "ACME_CONFLUENCE_TOKEN", which is not set/);
    });

    it("parses explicit sync_interval/sweep_interval duration strings and backfill_max_pages_per_hour", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([
          validConfluenceInstance({
            defaults: {
              trust_tier: 2,
              sensitivity: "internal",
              sync_interval: "5m",
              sweep_interval: "12h",
              backfill_max_pages_per_hour: 30,
            },
          }),
        ]),
      );

      const [instance] = loadConnectorsConfig().confluence.instances;

      expect(instance.syncIntervalMs).toBe(5 * 60_000);
      expect(instance.sweepIntervalMs).toBe(12 * 3_600_000);
      expect(instance.backfillMaxPagesPerHour).toBe(30);
    });

    it("accepts a bare-number duration as milliseconds", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: 12345 } })]),
      );

      expect(loadConnectorsConfig().confluence.instances[0]?.syncIntervalMs).toBe(12345);
    });

    it("rejects an unparseable duration string", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: "soon" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/expected a duration like/);
    });

    it("rejects a non-positive backfill_max_pages_per_hour", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", backfill_max_pages_per_hour: 0 } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/backfill_max_pages_per_hour must be a positive number/);
    });

    it("rejects an empty-string key distinctly from a missing one (exact path in the message)", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv("CONNECTORS_CONFLUENCE_INSTANCES", JSON.stringify([validConfluenceInstance({ key: "" })]));

      expect(() => loadConnectorsConfig()).toThrow("CONNECTORS_CONFLUENCE_INSTANCES[0].key: required non-empty string");
    });

    it("fails fast with the exact path when tenant_id is missing", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      const instance = validConfluenceInstance();
      delete (instance as Record<string, unknown>).tenant_id;
      vi.stubEnv("CONNECTORS_CONFLUENCE_INSTANCES", JSON.stringify([instance]));

      expect(() => loadConnectorsConfig()).toThrow("CONNECTORS_CONFLUENCE_INSTANCES[0].tenant_id: required non-empty string");
    });

    it("includes the exact expected source and configured env var name in the mismatch error message", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ source: "slack" })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_CONFLUENCE_INSTANCES[0].source: declares source "slack", which is either unknown or does not match the "confluence" source this instance is configured under (CONNECTORS_CONFLUENCE_INSTANCES)',
      );
    });

    it("throws the exact message (including the joined allowed list) when defaults.trust_tier is missing", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { sensitivity: "internal" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        "CONNECTORS_CONFLUENCE_INSTANCES[0].defaults.trust_tier: trust_tier must be 1, 2, or 3, got undefined",
      );
    });

    it("throws the exact message (including the joined allowed list) when defaults.sensitivity is missing", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2 } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        "CONNECTORS_CONFLUENCE_INSTANCES[0].defaults.sensitivity: sensitivity must be one of public, internal, restricted, confidential, got undefined",
      );
    });

    it("rejects an out-of-list sensitivity value with the exact joined-list message", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "bogus" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_CONFLUENCE_INSTANCES[0].defaults.sensitivity: sensitivity must be one of public, internal, restricted, confidential, got "bogus"',
      );
    });

    it.each(["public", "internal", "restricted", "confidential"] as const)(
      "accepts %s as a valid instance-level sensitivity",
      (sensitivity) => {
        vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
        vi.stubEnv(
          "CONNECTORS_CONFLUENCE_INSTANCES",
          JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity } })]),
        );

        expect(loadConnectorsConfig().confluence.instances[0]?.sensitivity).toBe(sensitivity);
      },
    );

    it("lets a container override sensitivity independently of the instance default", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([
          validConfluenceInstance({
            defaults: { trust_tier: 2, sensitivity: "internal" },
            containers: [{ key: "ARCH", scopes: ["global"], sensitivity: "confidential" }],
          }),
        ]),
      );

      const [instance] = loadConnectorsConfig().confluence.instances;

      expect(instance.containers[0]?.sensitivity).toBe("confidential");
    });

    it("rejects a scopes array containing an empty-string element", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ containers: [{ key: "ARCH", scopes: [""] }] })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/scopes must be a non-empty array of strings/);
    });

    it("rejects a scopes array with a mix of one valid and one invalid element (every, not some)", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ containers: [{ key: "ARCH", scopes: ["global", ""] }] })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/scopes must be a non-empty array of strings/);
    });

    it("rejects a scopes array containing a non-string element", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ containers: [{ key: "ARCH", scopes: [["nested"]] }] })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/scopes must be a non-empty array of strings/);
    });

    it("fails fast with the exact path when a container key is missing", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ containers: [{ scopes: ["global"] }] })]),
      );

      expect(() => loadConnectorsConfig()).toThrow("CONNECTORS_CONFLUENCE_INSTANCES[?].containers[0].key: required non-empty string");
    });

    it("throws the exact message when sync_interval has no matching unit suffix", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: "soon" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_CONFLUENCE_INSTANCES[0].defaults.sync_interval: expected a duration like "15m"/"24h" or a positive number of milliseconds, got "soon"',
      );
    });

    it("throws the exact message when backfill_max_pages_per_hour is non-positive", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", backfill_max_pages_per_hour: 0 } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        "CONNECTORS_CONFLUENCE_INSTANCES[0].defaults.backfill_max_pages_per_hour: backfill_max_pages_per_hour must be a positive number, got 0",
      );
    });

    it("rejects a bare numeral duration string with no unit suffix", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: "5" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/expected a duration like/);
    });

    it("rejects a negative number sync_interval", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: -5 } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/expected a duration like/);
    });

    it("rejects a zero sync_interval (not > 0)", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: 0 } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/expected a duration like/);
    });

    it("rejects a boolean sync_interval value", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: true } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/expected a duration like/);
    });

    it("rejects a duration string with trailing garbage after a valid unit (end anchor)", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: "15mxyz" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/expected a duration like/);
    });

    it("rejects a duration string with a valid unit only mid-string (start anchor)", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: "xyz15m" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/expected a duration like/);
    });

    it("trims surrounding whitespace before matching a duration string", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: " 15m " } })]),
      );

      expect(loadConnectorsConfig().confluence.instances[0]?.syncIntervalMs).toBe(15 * 60_000);
    });

    it("fails fast when the referenced env var is set but empty (not just unset)", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "");
      vi.stubEnv("CONNECTORS_CONFLUENCE_INSTANCES", JSON.stringify([validConfluenceInstance()]));

      expect(() => loadConnectorsConfig()).toThrow('references env var "ACME_CONFLUENCE_TOKEN", which is not set');
    });

    it("rejects an out-of-range backfill_max_pages_per_hour that is not a finite number (e.g. a non-numeric string)", () => {
      vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_CONFLUENCE_INSTANCES",
        JSON.stringify([validConfluenceInstance({ defaults: { trust_tier: 2, sensitivity: "internal", backfill_max_pages_per_hour: "abc" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/backfill_max_pages_per_hour must be a positive number/);
    });
  });

  describe("github instances", () => {
    function validGitHubInstance(overrides: Record<string, unknown> = {}) {
      return {
        key: "acme-github",
        tenant_id: "22222222-2222-2222-2222-222222222222",
        auth: { api_token_ref: "env:ACME_GITHUB_TOKEN" },
        defaults: { trust_tier: 2, sensitivity: "internal" },
        containers: [{ key: "acme/widgets", scopes: ["global"] }],
        ...overrides,
      };
    }

    it("defaults base_url to the public GitHub API when omitted", () => {
      vi.stubEnv("ACME_GITHUB_TOKEN", "shh-secret");
      vi.stubEnv("CONNECTORS_GITHUB_INSTANCES", JSON.stringify([validGitHubInstance()]));

      expect(loadConnectorsConfig().github.instances[0]?.baseUrl).toBe("https://api.github.com");
    });

    it("honors an explicit base_url (GitHub Enterprise Server)", () => {
      vi.stubEnv("ACME_GITHUB_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_GITHUB_INSTANCES",
        JSON.stringify([validGitHubInstance({ auth: { base_url: "https://github.acme.internal/api/v3", api_token_ref: "env:ACME_GITHUB_TOKEN" } })]),
      );

      expect(loadConnectorsConfig().github.instances[0]?.baseUrl).toBe("https://github.acme.internal/api/v3");
    });

    it("still requires an api_token_ref", () => {
      vi.stubEnv("CONNECTORS_GITHUB_INSTANCES", JSON.stringify([validGitHubInstance({ auth: {} })]));

      expect(() => loadConnectorsConfig()).toThrow(/auth.api_token_ref/);
    });

    it("accepts a matching declared source as a no-op", () => {
      vi.stubEnv("ACME_GITHUB_TOKEN", "shh-secret");
      vi.stubEnv("CONNECTORS_GITHUB_INSTANCES", JSON.stringify([validGitHubInstance({ source: "github" })]));

      expect(() => loadConnectorsConfig()).not.toThrow();
    });

    it("fails fast with the exact path when key is missing", () => {
      vi.stubEnv("ACME_GITHUB_TOKEN", "shh-secret");
      const instance = validGitHubInstance();
      delete (instance as Record<string, unknown>).key;
      vi.stubEnv("CONNECTORS_GITHUB_INSTANCES", JSON.stringify([instance]));

      expect(() => loadConnectorsConfig()).toThrow("CONNECTORS_GITHUB_INSTANCES[0].key: required non-empty string");
    });

    it("fails fast with the exact path when tenant_id is missing", () => {
      vi.stubEnv("ACME_GITHUB_TOKEN", "shh-secret");
      const instance = validGitHubInstance();
      delete (instance as Record<string, unknown>).tenant_id;
      vi.stubEnv("CONNECTORS_GITHUB_INSTANCES", JSON.stringify([instance]));

      expect(() => loadConnectorsConfig()).toThrow("CONNECTORS_GITHUB_INSTANCES[0].tenant_id: required non-empty string");
    });

    it("throws the exact message when sync_interval is unparseable", () => {
      vi.stubEnv("ACME_GITHUB_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_GITHUB_INSTANCES",
        JSON.stringify([validGitHubInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: "soon" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_GITHUB_INSTANCES[0].defaults.sync_interval: expected a duration like "15m"/"24h" or a positive number of milliseconds, got "soon"',
      );
    });

    it("throws the exact message when backfill_max_pages_per_hour is non-positive", () => {
      vi.stubEnv("ACME_GITHUB_TOKEN", "shh-secret");
      vi.stubEnv(
        "CONNECTORS_GITHUB_INSTANCES",
        JSON.stringify([validGitHubInstance({ defaults: { trust_tier: 2, sensitivity: "internal", backfill_max_pages_per_hour: 0 } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        "CONNECTORS_GITHUB_INSTANCES[0].defaults.backfill_max_pages_per_hour: backfill_max_pages_per_hour must be a positive number, got 0",
      );
    });
  });

  describe("slack instances", () => {
    function validSlackInstance(overrides: Record<string, unknown> = {}) {
      return {
        key: "acme-slack",
        tenant_id: "33333333-3333-3333-3333-333333333333",
        auth: { bot_token_ref: "env:ACME_SLACK_BOT_TOKEN" },
        defaults: { trust_tier: 3, sensitivity: "internal" },
        containers: [{ key: "C0123", scopes: ["global"] }],
        ...overrides,
      };
    }

    it("resolves bot_token_ref and defaults digest_granularity to undefined (connector applies 'day')", () => {
      vi.stubEnv("ACME_SLACK_BOT_TOKEN", "xoxb-secret");
      vi.stubEnv("CONNECTORS_SLACK_INSTANCES", JSON.stringify([validSlackInstance()]));

      const [instance] = loadConnectorsConfig().slack.instances;

      expect(instance).toMatchObject({ botToken: "xoxb-secret", digestGranularity: undefined });
      expect(instance.containers[0]).toMatchObject({ containerKey: "C0123", digestGranularity: undefined });
    });

    it("carries an instance-level digest_granularity through", () => {
      vi.stubEnv("ACME_SLACK_BOT_TOKEN", "xoxb-secret");
      vi.stubEnv(
        "CONNECTORS_SLACK_INSTANCES",
        JSON.stringify([validSlackInstance({ defaults: { trust_tier: 3, sensitivity: "internal", digest_granularity: "week" } })]),
      );

      expect(loadConnectorsConfig().slack.instances[0]?.digestGranularity).toBe("week");
    });

    it("lets a container override digest_granularity independently of the instance default", () => {
      vi.stubEnv("ACME_SLACK_BOT_TOKEN", "xoxb-secret");
      vi.stubEnv(
        "CONNECTORS_SLACK_INSTANCES",
        JSON.stringify([
          validSlackInstance({
            defaults: { trust_tier: 3, sensitivity: "internal", digest_granularity: "day" },
            containers: [{ key: "C0123", scopes: ["global"], digest_granularity: "hour" }],
          }),
        ]),
      );

      expect(loadConnectorsConfig().slack.instances[0]?.containers[0]?.digestGranularity).toBe("hour");
    });

    it("rejects an invalid digest_granularity value", () => {
      vi.stubEnv("ACME_SLACK_BOT_TOKEN", "xoxb-secret");
      vi.stubEnv(
        "CONNECTORS_SLACK_INSTANCES",
        JSON.stringify([validSlackInstance({ defaults: { trust_tier: 3, sensitivity: "internal", digest_granularity: "fortnight" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(/digest_granularity must be one of/);
    });

    it("requires bot_token_ref, not api_token_ref", () => {
      vi.stubEnv("CONNECTORS_SLACK_INSTANCES", JSON.stringify([validSlackInstance({ auth: {} })]));

      expect(() => loadConnectorsConfig()).toThrow(/auth.bot_token_ref/);
    });

    it("accepts a matching declared source as a no-op", () => {
      vi.stubEnv("ACME_SLACK_BOT_TOKEN", "xoxb-secret");
      vi.stubEnv("CONNECTORS_SLACK_INSTANCES", JSON.stringify([validSlackInstance({ source: "slack" })]));

      expect(() => loadConnectorsConfig()).not.toThrow();
    });

    it("fails fast with the exact path when key is missing", () => {
      vi.stubEnv("ACME_SLACK_BOT_TOKEN", "xoxb-secret");
      const instance = validSlackInstance();
      delete (instance as Record<string, unknown>).key;
      vi.stubEnv("CONNECTORS_SLACK_INSTANCES", JSON.stringify([instance]));

      expect(() => loadConnectorsConfig()).toThrow("CONNECTORS_SLACK_INSTANCES[0].key: required non-empty string");
    });

    it("fails fast with the exact path when tenant_id is missing", () => {
      vi.stubEnv("ACME_SLACK_BOT_TOKEN", "xoxb-secret");
      const instance = validSlackInstance();
      delete (instance as Record<string, unknown>).tenant_id;
      vi.stubEnv("CONNECTORS_SLACK_INSTANCES", JSON.stringify([instance]));

      expect(() => loadConnectorsConfig()).toThrow("CONNECTORS_SLACK_INSTANCES[0].tenant_id: required non-empty string");
    });

    it("throws the exact message when sync_interval is unparseable", () => {
      vi.stubEnv("ACME_SLACK_BOT_TOKEN", "xoxb-secret");
      vi.stubEnv(
        "CONNECTORS_SLACK_INSTANCES",
        JSON.stringify([validSlackInstance({ defaults: { trust_tier: 3, sensitivity: "internal", sync_interval: "soon" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_SLACK_INSTANCES[0].defaults.sync_interval: expected a duration like "15m"/"24h" or a positive number of milliseconds, got "soon"',
      );
    });

    it("throws the exact message when a container's digest_granularity is invalid", () => {
      vi.stubEnv("ACME_SLACK_BOT_TOKEN", "xoxb-secret");
      vi.stubEnv(
        "CONNECTORS_SLACK_INSTANCES",
        JSON.stringify([validSlackInstance({ containers: [{ key: "C0123", scopes: ["global"], digest_granularity: "biweekly" }] })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_SLACK_INSTANCES[0].containers[0].digest_granularity: digest_granularity must be one of day, hour, week, got "biweekly"',
      );
    });
  });

  describe("code instances", () => {
    function validCodeInstance(overrides: Record<string, unknown> = {}) {
      return {
        key: "acme-code",
        tenant_id: "44444444-4444-4444-4444-444444444444",
        defaults: { trust_tier: 2, sensitivity: "internal" },
        containers: [{ key: "widgets-main", repo: "acme/widgets", repo_path: "/repos/widgets", branch: "main", scopes: ["global"] }],
        ...overrides,
      };
    }

    it("requires no auth block at all", () => {
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([validCodeInstance()]));

      const [instance] = loadConnectorsConfig().code.instances;
      expect(instance.containers).toEqual([
        {
          containerKey: "widgets-main",
          scopes: ["global"],
          trustTier: 2,
          sensitivity: "internal",
          repo: "acme/widgets",
          repoPath: "/repos/widgets",
          branch: "main",
        },
      ]);
    });

    it.each([
      ["repo", "CONNECTORS_CODE_INSTANCES[0].containers[0].repo: required non-empty string"],
      ["repo_path", "CONNECTORS_CODE_INSTANCES[0].containers[0].repo_path: required non-empty string"],
      ["branch", "CONNECTORS_CODE_INSTANCES[0].containers[0].branch: required non-empty string"],
    ])("fails fast with the exact path when a container is missing %s", (missingField, expectedMessage) => {
      const container: Record<string, unknown> = {
        key: "widgets-main",
        repo: "acme/widgets",
        repo_path: "/repos/widgets",
        branch: "main",
        scopes: ["global"],
      };
      delete container[missingField];
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([validCodeInstance({ containers: [container] })]));

      expect(() => loadConnectorsConfig()).toThrow(expectedMessage);
    });

    it("accepts a matching declared source as a no-op", () => {
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([validCodeInstance({ source: "code" })]));

      expect(() => loadConnectorsConfig()).not.toThrow();
    });

    it("fails fast with the exact path when key is missing", () => {
      const instance = validCodeInstance();
      delete (instance as Record<string, unknown>).key;
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([instance]));

      expect(() => loadConnectorsConfig()).toThrow("CONNECTORS_CODE_INSTANCES[0].key: required non-empty string");
    });

    it("fails fast with the exact path when tenant_id is missing", () => {
      const instance = validCodeInstance();
      delete (instance as Record<string, unknown>).tenant_id;
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([instance]));

      expect(() => loadConnectorsConfig()).toThrow("CONNECTORS_CODE_INSTANCES[0].tenant_id: required non-empty string");
    });

    it("throws the exact message when sync_interval is unparseable", () => {
      vi.stubEnv(
        "CONNECTORS_CODE_INSTANCES",
        JSON.stringify([validCodeInstance({ defaults: { trust_tier: 2, sensitivity: "internal", sync_interval: "soon" } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_CODE_INSTANCES[0].defaults.sync_interval: expected a duration like "15m"/"24h" or a positive number of milliseconds, got "soon"',
      );
    });

    it("throws the exact message when backfill_max_pages_per_hour is non-positive", () => {
      vi.stubEnv(
        "CONNECTORS_CODE_INSTANCES",
        JSON.stringify([validCodeInstance({ defaults: { trust_tier: 2, sensitivity: "internal", backfill_max_pages_per_hour: 0 } })]),
      );

      expect(() => loadConnectorsConfig()).toThrow(
        "CONNECTORS_CODE_INSTANCES[0].defaults.backfill_max_pages_per_hour: backfill_max_pages_per_hour must be a positive number, got 0",
      );
    });

    it("parses valid include/exclude glob pattern arrays onto the container", () => {
      const container = {
        key: "widgets-main",
        repo: "acme/widgets",
        repo_path: "/repos/widgets",
        branch: "main",
        scopes: ["global"],
        include: ["src/**"],
        exclude: ["src/generated/**", "vendor/**"],
      };
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([validCodeInstance({ containers: [container] })]));

      const [instance] = loadConnectorsConfig().code.instances;

      expect(instance.containers[0]).toMatchObject({
        include: ["src/**"],
        exclude: ["src/generated/**", "vendor/**"],
      });
    });

    it("leaves include/exclude undefined when a container declares neither", () => {
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([validCodeInstance()]));

      const [instance] = loadConnectorsConfig().code.instances;

      expect(instance.containers[0]!.include).toBeUndefined();
      expect(instance.containers[0]!.exclude).toBeUndefined();
    });

    it("parses default_excludes onto the container as defaultExcludes, undefined when omitted", () => {
      const base = { key: "w", repo: "acme/widgets", repo_path: "/repos/widgets", branch: "main", scopes: ["global"] };
      vi.stubEnv(
        "CONNECTORS_CODE_INSTANCES",
        JSON.stringify([validCodeInstance({ containers: [{ ...base, default_excludes: false }, { ...base, key: "x" }] })]),
      );

      const [instance] = loadConnectorsConfig().code.instances;

      expect(instance.containers[0]!.defaultExcludes).toBe(false);
      expect(instance.containers[1]!.defaultExcludes).toBeUndefined();
    });

    it("fails fast with the exact path when default_excludes is not a boolean", () => {
      const container = { key: "w", repo: "acme/widgets", repo_path: "/repos/widgets", branch: "main", scopes: ["global"], default_excludes: "no" };
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([validCodeInstance({ containers: [container] })]));

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_CODE_INSTANCES[0].containers[0].default_excludes: must be a boolean, got "no"',
      );
    });

    it("fails fast at load time with the exact path when a container's exclude pattern is an invalid glob", () => {
      const container = {
        key: "widgets-main",
        repo: "acme/widgets",
        repo_path: "/repos/widgets",
        branch: "main",
        scopes: ["global"],
        exclude: ["src/[a-z.ts"],
      };
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([validCodeInstance({ containers: [container] })]));

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_CODE_INSTANCES[0].containers[0].exclude: invalid glob pattern "src/[a-z.ts"',
      );
    });

    it("fails fast at load time with the exact path when a container's include pattern is an invalid glob", () => {
      const container = {
        key: "widgets-main",
        repo: "acme/widgets",
        repo_path: "/repos/widgets",
        branch: "main",
        scopes: ["global"],
        include: ["src/**/*.{ts"],
      };
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([validCodeInstance({ containers: [container] })]));

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_CODE_INSTANCES[0].containers[0].include: invalid glob pattern "src/**/*.{ts"',
      );
    });

    it("rejects a non-array include/exclude value", () => {
      const container = {
        key: "widgets-main",
        repo: "acme/widgets",
        repo_path: "/repos/widgets",
        branch: "main",
        scopes: ["global"],
        exclude: "vendor/**",
      };
      vi.stubEnv("CONNECTORS_CODE_INSTANCES", JSON.stringify([validCodeInstance({ containers: [container] })]));

      expect(() => loadConnectorsConfig()).toThrow(
        'CONNECTORS_CODE_INSTANCES[0].containers[0].exclude: must be an array of non-empty glob pattern strings, got "vendor/**"',
      );
    });
  });
});

describe("mapping helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("toConfluenceInstanceConfigs maps containers to their mode/rootPageId shape", () => {
    vi.stubEnv("ACME_CONFLUENCE_TOKEN", "shh-secret");
    vi.stubEnv(
      "CONNECTORS_CONFLUENCE_INSTANCES",
      JSON.stringify([
        {
          key: "acme-confluence",
          tenant_id: "11111111-1111-1111-1111-111111111111",
          auth: { base_url: "https://acme.atlassian.net/wiki", api_token_ref: "env:ACME_CONFLUENCE_TOKEN" },
          defaults: { trust_tier: 2, sensitivity: "internal" },
          containers: [
            { key: "ARCH", scopes: ["global"] },
            { key: "42", scopes: ["project:pricing"], mode: "page_subtree", root_page_id: "42" },
          ],
        },
      ]),
    );

    const config = loadConnectorsConfig();
    const mapped = toConfluenceInstanceConfigs(config.confluence.instances);

    expect(mapped).toEqual([
      {
        connectorInstance: "acme-confluence",
        tenantId: "11111111-1111-1111-1111-111111111111",
        baseUrl: "https://acme.atlassian.net/wiki",
        apiToken: "shh-secret",
        containers: [
          { containerKey: "ARCH", mode: "space", rootPageId: undefined },
          { containerKey: "42", mode: "page_subtree", rootPageId: "42" },
        ],
      },
    ]);
  });

  it("toGitHubInstanceConfigs collapses containers to bare containerKeys", () => {
    vi.stubEnv("ACME_GITHUB_TOKEN", "shh-secret");
    vi.stubEnv(
      "CONNECTORS_GITHUB_INSTANCES",
      JSON.stringify([
        {
          key: "acme-github",
          tenant_id: "22222222-2222-2222-2222-222222222222",
          auth: { api_token_ref: "env:ACME_GITHUB_TOKEN" },
          defaults: { trust_tier: 2, sensitivity: "internal" },
          containers: [{ key: "acme/widgets", scopes: ["global"] }],
        },
      ]),
    );

    const mapped = toGitHubInstanceConfigs(loadConnectorsConfig().github.instances);

    expect(mapped).toEqual([
      {
        connectorInstance: "acme-github",
        tenantId: "22222222-2222-2222-2222-222222222222",
        baseUrl: "https://api.github.com",
        apiToken: "shh-secret",
        containerKeys: ["acme/widgets"],
      },
    ]);
  });

  it("toSlackInstanceConfigs maps containers to channel configs carrying their own digestGranularity", () => {
    vi.stubEnv("ACME_SLACK_BOT_TOKEN", "xoxb-secret");
    vi.stubEnv(
      "CONNECTORS_SLACK_INSTANCES",
      JSON.stringify([
        {
          key: "acme-slack",
          tenant_id: "33333333-3333-3333-3333-333333333333",
          auth: { bot_token_ref: "env:ACME_SLACK_BOT_TOKEN" },
          defaults: { trust_tier: 3, sensitivity: "internal" },
          containers: [{ key: "C0123", scopes: ["global"], digest_granularity: "hour" }],
        },
      ]),
    );

    const mapped = toSlackInstanceConfigs(loadConnectorsConfig().slack.instances);

    expect(mapped).toEqual([
      {
        connectorInstance: "acme-slack",
        tenantId: "33333333-3333-3333-3333-333333333333",
        botToken: "xoxb-secret",
        digestGranularity: undefined,
        channels: [{ containerKey: "C0123", digestGranularity: "hour" }],
      },
    ]);
  });

  it("toCodeInstanceConfigs maps containers to their repo/repoPath/branch shape", () => {
    vi.stubEnv(
      "CONNECTORS_CODE_INSTANCES",
      JSON.stringify([
        {
          key: "acme-code",
          tenant_id: "44444444-4444-4444-4444-444444444444",
          defaults: { trust_tier: 2, sensitivity: "internal" },
          containers: [{ key: "widgets-main", repo: "acme/widgets", repo_path: "/repos/widgets", branch: "main", scopes: ["global"] }],
        },
      ]),
    );

    const mapped = toCodeInstanceConfigs(loadConnectorsConfig().code.instances);

    expect(mapped).toEqual([
      {
        connectorInstance: "acme-code",
        tenantId: "44444444-4444-4444-4444-444444444444",
        containers: [{ key: "widgets-main", repo: "acme/widgets", repoPath: "/repos/widgets", branch: "main" }],
      },
    ]);
  });

  it("toCodeInstanceConfigs passes through a container's include/exclude patterns", () => {
    vi.stubEnv(
      "CONNECTORS_CODE_INSTANCES",
      JSON.stringify([
        {
          key: "acme-code",
          tenant_id: "44444444-4444-4444-4444-444444444444",
          defaults: { trust_tier: 2, sensitivity: "internal" },
          containers: [
            {
              key: "widgets-main",
              repo: "acme/widgets",
              repo_path: "/repos/widgets",
              branch: "main",
              scopes: ["global"],
              include: ["src/**"],
              exclude: ["vendor/**"],
            },
          ],
        },
      ]),
    );

    const mapped = toCodeInstanceConfigs(loadConnectorsConfig().code.instances);

    expect(mapped[0]!.containers[0]).toMatchObject({ include: ["src/**"], exclude: ["vendor/**"] });
  });

  describe("toRuntimeInstanceConfigs", () => {
    function confluenceConfig(overrides: Partial<ConnectorsConfig["confluence"]> = {}): ConnectorsConfig {
      const base: ConnectorsConfig = {
        confluence: {
          enabled: true,
          instances: [
            {
              connectorInstance: "acme-confluence",
              tenantId: "11111111-1111-1111-1111-111111111111",
              baseUrl: "https://acme.atlassian.net/wiki",
              apiToken: "shh-secret",
              trustTier: 2,
              sensitivity: "internal",
              syncIntervalMs: 900_000,
              sweepIntervalMs: 86_400_000,
              backfillMaxPagesPerHour: 60,
              containers: [
                { containerKey: "ARCH", scopes: ["global"], trustTier: 1, sensitivity: "internal", mode: "space" },
                { containerKey: "PRICING", scopes: ["project:pricing"], trustTier: 2, sensitivity: "internal", mode: "space" },
              ],
            },
          ],
        },
        slack: { enabled: false, instances: [] },
        github: { enabled: false, instances: [] },
        code: { enabled: false, instances: [] },
        notion: { enabled: false, instances: [] },
        runtime: { schedulerTickIntervalMs: 60_000 },
      };
      return { ...base, confluence: { ...base.confluence, ...overrides } };
    }

    it("builds one ConnectorInstanceConfig per enabled source's instance, one ContainerScheduleConfig per container", () => {
      const runtimeInstances = toRuntimeInstanceConfigs(confluenceConfig());

      expect(runtimeInstances).toHaveLength(1);
      const [instance] = runtimeInstances;
      expect(instance).toMatchObject({
        connectorInstance: "acme-confluence",
        tenantId: "11111111-1111-1111-1111-111111111111",
        source: "confluence",
        defaultContextDefaults: { scopes: [], trustTier: 2, sensitivity: "internal" },
      });
      expect(instance!.containers).toEqual([
        {
          containerKey: "ARCH",
          syncIntervalMs: 900_000,
          sweepIntervalMs: 86_400_000,
          backfillMaxPagesPerHour: 60,
          contextDefaultsOverride: { scopes: ["global"], trustTier: 1, sensitivity: "internal" },
        },
        {
          containerKey: "PRICING",
          syncIntervalMs: 900_000,
          sweepIntervalMs: 86_400_000,
          backfillMaxPagesPerHour: 60,
          contextDefaultsOverride: { scopes: ["project:pricing"], trustTier: 2, sensitivity: "internal" },
        },
      ]);
    });

    it("excludes a disabled source's instances from the automatic-scheduler shape entirely", () => {
      const runtimeInstances = toRuntimeInstanceConfigs(confluenceConfig({ enabled: false }));

      expect(runtimeInstances).toEqual([]);
    });

    it("tags each enabled source's runtime instances with that source's own name, not a neighbor's", () => {
      function minimalInstance(connectorInstance: string) {
        return {
          connectorInstance,
          tenantId: "99999999-9999-9999-9999-999999999999",
          trustTier: 2 as const,
          sensitivity: "internal" as const,
          syncIntervalMs: 900_000,
          sweepIntervalMs: 86_400_000,
          backfillMaxPagesPerHour: 60,
          containers: [{ containerKey: "C1", scopes: ["global"], trustTier: 2 as const, sensitivity: "internal" as const }],
        };
      }

      const config: ConnectorsConfig = {
        confluence: { enabled: true, instances: [minimalInstance("acme-confluence") as never] },
        slack: { enabled: true, instances: [minimalInstance("acme-slack") as never] },
        github: { enabled: true, instances: [minimalInstance("acme-github") as never] },
        code: { enabled: true, instances: [minimalInstance("acme-code") as never] },
        notion: { enabled: true, instances: [minimalInstance("acme-notion") as never] },
        runtime: { schedulerTickIntervalMs: 60_000 },
      };

      const runtimeInstances = toRuntimeInstanceConfigs(config);

      expect(runtimeInstances.map((i) => ({ connectorInstance: i.connectorInstance, source: i.source }))).toEqual([
        { connectorInstance: "acme-confluence", source: "confluence" },
        { connectorInstance: "acme-slack", source: "slack" },
        { connectorInstance: "acme-github", source: "github" },
        { connectorInstance: "acme-code", source: "code" },
        { connectorInstance: "acme-notion", source: "notion" },
      ]);
    });
  });
});

describe("notion instances", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const container = { key: "HANDBOOK", root_id: "0123-ABCD", root_type: "page", scopes: ["global"] };
  function stub(containers: unknown[] = [container], extra: Record<string, unknown> = {}): void {
    vi.stubEnv("NOTION_TOKEN", "secret");
    vi.stubEnv("CONNECTORS_NOTION_ENABLED", "true");
    vi.stubEnv(
      "CONNECTORS_NOTION_INSTANCES",
      JSON.stringify([{ key: "acme-notion", tenant_id: "t1", auth: { api_token_ref: "env:NOTION_TOKEN" }, containers, ...extra }]),
    );
  }

  it("defaults trust tier 2 and sensitivity internal, and maps to the connector and runtime shapes", () => {
    stub();
    const config = loadConnectorsConfig();

    expect(toNotionInstanceConfigs(config.notion.instances)).toEqual([
      {
        connectorInstance: "acme-notion",
        tenantId: "t1",
        apiToken: "secret",
        containers: [{ containerKey: "HANDBOOK", rootId: "0123-ABCD", rootType: "page" }],
      },
    ]);
    expect(toRuntimeInstanceConfigs(config)).toMatchObject([
      { source: "notion", containers: [{ contextDefaultsOverride: { scopes: ["global"], trustTier: 2, sensitivity: "internal" } }] },
    ]);
  });

  it.each([
    ["root_id", { ...container, root_id: undefined }],
    ["root_type", { ...container, root_type: undefined }],
    ["root_type", { ...container, root_type: "database" }],
    ["scopes", { ...container, scopes: undefined }],
  ])("fails at load on a bad %s", (field, bad) => {
    stub([bad]);
    expect(() => loadConnectorsConfig()).toThrow(new RegExp(field));
  });

  it("rejects the same root under two containers, however the id is written", () => {
    stub([container, { ...container, key: "OTHER", root_id: "0123abcd" }]);
    expect(() => loadConnectorsConfig()).toThrow(/must not overlap/);
  });

  it("rejects a literal token", () => {
    stub([container], { auth: { api_token_ref: "ntn_literal" } });
    expect(() => loadConnectorsConfig()).toThrow(/env:VAR_NAME/);
    expect(() => loadConnectorsConfig()).not.toThrow(/ntn_literal/);
  });

  it.each([undefined, "off", "shadow"])("refuses to run Notion with unchanged-document skipping %s", (mode) => {
    expect(() => requireSkipUnchangedForNotion(true, mode)).toThrow(/INDEXING_SKIP_UNCHANGED/);
  });

  it("accepts enforce mode, and any mode while Notion is disabled", () => {
    expect(() => requireSkipUnchangedForNotion(true, "enforce")).not.toThrow();
    expect(() => requireSkipUnchangedForNotion(false, "off")).not.toThrow();
  });
});
