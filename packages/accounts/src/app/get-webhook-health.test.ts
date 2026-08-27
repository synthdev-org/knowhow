// Unit test for GetWebhookHealth (rule-testing rule 4 — faked
// ListWebhookContainerHealth port from @knowhow/connectors-webhook). spec-
// connector-health.md Decision 2: `read, "ConnectorHealth"` is granted to
// BOTH roles unconditionally — mirrors get-connector-health.test.ts's own
// structure (no role can fail this particular gate, so the "CASL gate is
// genuinely wired" proof lives at domain/authorization.test.ts's full
// role/action/subject table, per that file's own JUDGMENT CALL comment).

import { describe, expect, it, vi } from "vitest";

import type { WebhookContainerHealthSummary } from "@knowhow/connectors-webhook";

import { GetWebhookHealth } from "./get-webhook-health.js";

const TENANT_A_SUMMARIES: WebhookContainerHealthSummary[] = [
  {
    containerId: "container-a",
    name: "Zapier feed",
    lastReceivedAt: "2026-08-05T00:00:00.000Z",
    lastDeliveredAt: "2026-08-05T00:00:05.000Z",
    lastError: null,
    lastErrorAt: null,
    parkedCount: 0,
  },
];

describe("GetWebhookHealth.execute", () => {
  it("returns the port's result verbatim for an admin", async () => {
    const listWebhookContainerHealth = { execute: vi.fn(async () => TENANT_A_SUMMARIES) };
    const useCase = new GetWebhookHealth({ listWebhookContainerHealth });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "tenant-a" })).resolves.toEqual(TENANT_A_SUMMARIES);
    expect(listWebhookContainerHealth.execute).toHaveBeenCalledWith("tenant-a");
  });

  it("returns the port's result verbatim for a member — informational reads are granted to both roles", async () => {
    const listWebhookContainerHealth = { execute: vi.fn(async () => TENANT_A_SUMMARIES) };
    const useCase = new GetWebhookHealth({ listWebhookContainerHealth });

    await expect(useCase.execute({ actingRole: "member", tenantId: "tenant-a" })).resolves.toEqual(TENANT_A_SUMMARIES);
  });

  it("passes only the calling tenant's id through to the port — a session for tenant A never surfaces tenant B's data", async () => {
    // The port itself owns tenant scoping/RLS (proven at the Postgres
    // integration level); this wrapper's own job is to never substitute or
    // leak a different tenantId than the one on the resolved session. A
    // fake port keyed by tenantId stands in for two tenants' real data.
    const byTenant: Record<string, WebhookContainerHealthSummary[]> = {
      "tenant-a": TENANT_A_SUMMARIES,
      "tenant-b": [
        {
          containerId: "container-b",
          name: "Make feed",
          lastReceivedAt: null,
          lastDeliveredAt: null,
          lastError: "delivery failed",
          lastErrorAt: "2026-08-05T00:00:00.000Z",
          parkedCount: 3,
        },
      ],
    };
    const listWebhookContainerHealth = { execute: vi.fn(async (tenantId: string) => byTenant[tenantId] ?? []) };
    const useCase = new GetWebhookHealth({ listWebhookContainerHealth });

    const result = await useCase.execute({ actingRole: "admin", tenantId: "tenant-a" });

    expect(result).toEqual(TENANT_A_SUMMARIES);
    expect(result.some((summary) => summary.containerId === "container-b")).toBe(false);
    expect(listWebhookContainerHealth.execute).toHaveBeenCalledTimes(1);
    expect(listWebhookContainerHealth.execute).toHaveBeenCalledWith("tenant-a");
  });
});
