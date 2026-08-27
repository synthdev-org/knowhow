import { describe, expect, it } from "vitest";

import {
  listSourceContainers,
  resolveContainerConfig,
  resolveSourceSweepIntervalMs,
  uniqueSourceTenantPairs,
} from "./container-config.js";
import type { ConnectorInstanceConfig } from "./types.js";

const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

function instances(): ConnectorInstanceConfig[] {
  return [
    {
      connectorInstance: "acme-confluence",
      tenantId: TENANT_A,
      source: "confluence",
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containers: [
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: { trustTier: 1 } },
        { containerKey: "PRICING", syncIntervalMs: 900_000, sweepIntervalMs: 86_400_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ],
    },
    {
      connectorInstance: "acme-confluence-2",
      tenantId: TENANT_A,
      source: "confluence",
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containers: [
        { containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 43_200_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} },
      ],
    },
    {
      connectorInstance: "acme-slack",
      tenantId: TENANT_A,
      source: "slack",
      defaultContextDefaults: { scopes: ["global"], trustTier: 3, sensitivity: "internal" },
      containers: [],
    },
    {
      connectorInstance: "other-confluence",
      tenantId: TENANT_B,
      source: "confluence",
      defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
      containers: [{ containerKey: "ARCH", syncIntervalMs: 900_000, sweepIntervalMs: 3_600_000, backfillMaxPagesPerHour: 60, contextDefaultsOverride: {} }],
    },
  ];
}

describe("resolveContainerConfig", () => {
  it("composes container override over instance default", () => {
    const config = resolveContainerConfig(instances(), "acme-confluence", "ARCH");
    expect(config?.contextDefaults).toEqual({ scopes: ["global"], trustTier: 1, sensitivity: "internal" });
    expect(config?.tenantId).toBe(TENANT_A);
    expect(config?.source).toBe("confluence");
  });

  it("returns undefined for an unconfigured connector instance", () => {
    expect(resolveContainerConfig(instances(), "no-such-instance", "ARCH")).toBeUndefined();
  });

  it("returns undefined for an unconfigured container within a real instance", () => {
    expect(resolveContainerConfig(instances(), "acme-confluence", "NO-SUCH-CONTAINER")).toBeUndefined();
  });
});

describe("listSourceContainers", () => {
  it("returns every configured (instance, container) pair for a (tenant, source), across instances, excluding other tenants/sources", () => {
    const refs = listSourceContainers(instances(), TENANT_A, "confluence");
    expect(refs).toEqual(
      expect.arrayContaining([
        { connectorInstance: "acme-confluence", containerKey: "ARCH" },
        { connectorInstance: "acme-confluence", containerKey: "PRICING" },
        { connectorInstance: "acme-confluence-2", containerKey: "ARCH" },
      ]),
    );
    expect(refs).toHaveLength(3);
  });

  it("is empty for a source with no configured containers", () => {
    expect(listSourceContainers(instances(), TENANT_A, "slack")).toEqual([]);
    expect(listSourceContainers(instances(), TENANT_A, "github")).toEqual([]);
  });
});

describe("resolveSourceSweepIntervalMs", () => {
  it("is the tightest (minimum) sweepIntervalMs across every configured container of every instance", () => {
    // ARCH@acme-confluence=1h, PRICING@acme-confluence=24h, ARCH@acme-confluence-2=12h -> min is 1h.
    expect(resolveSourceSweepIntervalMs(instances(), TENANT_A, "confluence")).toBe(3_600_000);
  });

  it("is undefined when the source has no configured containers", () => {
    expect(resolveSourceSweepIntervalMs(instances(), TENANT_A, "slack")).toBeUndefined();
  });
});

describe("uniqueSourceTenantPairs", () => {
  it("returns one entry per distinct (tenantId, source), regardless of instance count", () => {
    const pairs = uniqueSourceTenantPairs(instances());
    expect(pairs).toEqual(
      expect.arrayContaining([
        { tenantId: TENANT_A, source: "confluence" },
        { tenantId: TENANT_A, source: "slack" },
        { tenantId: TENANT_B, source: "confluence" },
      ]),
    );
    expect(pairs).toHaveLength(3);
  });
});
