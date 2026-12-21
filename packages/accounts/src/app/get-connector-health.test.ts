// Unit test for GetConnectorHealth (rule-testing rule 4 — faked
// ListConnectorHealth port from @knowhow/connectors-runtime). spec-connector-
// health.md Decision 2: `read, "ConnectorHealth"` is granted to BOTH roles
// unconditionally — mirrors get-license-status.test.ts's own structure
// (no role can fail this particular gate, so the "CASL gate is genuinely
// wired" proof lives at domain/authorization.test.ts's full role/action/
// subject table, per that file's own JUDGMENT CALL comment).

import { describe, expect, it, vi } from "vitest";

import type { ConnectorHealthSummary } from "@knowhow/connectors-runtime";

import { GetConnectorHealth } from "./get-connector-health.js";

const TENANT_A_SUMMARIES: ConnectorHealthSummary[] = [
  {
    connectorInstance: "acme-confluence",
    containerKey: "ARCH",
    status: "healthy",
    cursor: "cursor-1",
    lastIncrementalAt: "2026-08-01T00:00:00.000Z",
    lastSweepAt: null,
    lastError: null,
    consecutiveFailures: 0,
    quarantined: false,
    nextAttemptAt: null,
    lastRunDocumentsDelivered: 0,
    lastRunDocumentsFailed: 0,
    lastRunOutcome: null,
    errorClass: null,
    updatedAt: "2026-08-01T00:00:00.000Z",
  },
];

describe("GetConnectorHealth.execute", () => {
  it("returns the port's result verbatim for an admin", async () => {
    const listConnectorHealth = { execute: vi.fn(async () => TENANT_A_SUMMARIES) };
    const useCase = new GetConnectorHealth({ listConnectorHealth });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "tenant-a" })).resolves.toEqual(TENANT_A_SUMMARIES);
    expect(listConnectorHealth.execute).toHaveBeenCalledWith("tenant-a");
  });

  it("returns the port's result verbatim for a member — informational reads are granted to both roles", async () => {
    const listConnectorHealth = { execute: vi.fn(async () => TENANT_A_SUMMARIES) };
    const useCase = new GetConnectorHealth({ listConnectorHealth });

    await expect(useCase.execute({ actingRole: "member", tenantId: "tenant-a" })).resolves.toEqual(TENANT_A_SUMMARIES);
  });

  it("passes only the calling tenant's id through to the port — a session for tenant A never surfaces tenant B's data", async () => {
    // The port itself owns tenant scoping/RLS (proven at the Postgres
    // integration level); this wrapper's own job is to never substitute or
    // leak a different tenantId than the one on the resolved session. A
    // fake port keyed by tenantId stands in for two tenants' real data.
    const byTenant: Record<string, ConnectorHealthSummary[]> = {
      "tenant-a": TENANT_A_SUMMARIES,
      "tenant-b": [
        {
          connectorInstance: "beta-slack",
          containerKey: "GENERAL",
          status: "quarantined",
          cursor: null,
          lastIncrementalAt: null,
          lastSweepAt: null,
          lastError: "auth failed",
          consecutiveFailures: 9,
          quarantined: true,
          nextAttemptAt: null,
          lastRunDocumentsDelivered: 0,
          lastRunDocumentsFailed: 0,
          lastRunOutcome: "failed",
          errorClass: "persistent",
          updatedAt: "2026-08-01T00:00:00.000Z",
        },
      ],
    };
    const listConnectorHealth = { execute: vi.fn(async (tenantId: string) => byTenant[tenantId] ?? []) };
    const useCase = new GetConnectorHealth({ listConnectorHealth });

    const result = await useCase.execute({ actingRole: "admin", tenantId: "tenant-a" });

    expect(result).toEqual(TENANT_A_SUMMARIES);
    expect(result.some((summary) => summary.connectorInstance === "beta-slack")).toBe(false);
    expect(listConnectorHealth.execute).toHaveBeenCalledTimes(1);
    expect(listConnectorHealth.execute).toHaveBeenCalledWith("tenant-a");
  });
});
