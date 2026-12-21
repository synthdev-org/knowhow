import { describe, expect, it, vi } from "vitest";

import { ForbiddenError } from "../domain/errors.js";
import { GetConnectorFailingDocuments } from "./get-connector-failing-documents.js";

const result = { total: 1, documents: [{ sourceId: "i:a", title: null, lastAttemptedAt: "2026-08-01T00:00:00.000Z", lastError: "boom", errorClass: "persistent" as const }] };

describe("GetConnectorFailingDocuments", () => {
  it("delegates for an admin, passing the tenant and container through", async () => {
    const listConnectorFailingDocuments = { execute: vi.fn(async () => result) };
    const out = await new GetConnectorFailingDocuments({ listConnectorFailingDocuments }).execute({ actingRole: "admin", tenantId: "t", connectorInstance: "i", containerKey: "c", limit: 10 });
    expect(out).toBe(result);
    expect(listConnectorFailingDocuments.execute).toHaveBeenCalledWith("t", "i", "c", 10);
  });

  it("rejects a member without touching the use case", async () => {
    const listConnectorFailingDocuments = { execute: vi.fn(async () => result) };
    await expect(
      new GetConnectorFailingDocuments({ listConnectorFailingDocuments }).execute({ actingRole: "member", tenantId: "t", connectorInstance: "i", containerKey: "c", limit: 10 }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(listConnectorFailingDocuments.execute).not.toHaveBeenCalled();
  });
});
