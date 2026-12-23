import { describe, expect, it } from "vitest";

import { DocumentStatusLimitExceededError } from "./list-document-status.js";
import { ListConnectorFailingDocuments } from "./list-connector-failing-documents.js";
import { fakeDocumentStatusStore } from "./test-support.js";

const TENANT = "11111111-1111-1111-1111-111111111111";

function seed(rows: Map<string, unknown>, sourceId: string, containerKey: string, lastError: string | null, attemptedAt: string) {
  rows.set(`${TENANT}|github|${sourceId}`, {
    tenantId: TENANT,
    source: "github",
    sourceId,
    containerKey,
    spaceKey: null,
    title: sourceId,
    lastAttemptedAt: attemptedAt,
    lastSuccessAt: lastError === null ? attemptedAt : null,
    lastError,
  });
}

describe("ListConnectorFailingDocuments", () => {
  it("returns only this container's currently failing documents, newest first, with total beyond the limit, sanitized and classified", async () => {
    const { store, rows } = fakeDocumentStatusStore();
    seed(rows, "inst:a", "repo", "Entity failed to be updated: 3", "2026-08-01T00:00:01.000Z");
    seed(rows, "inst:b", "repo", "boom https://x.test/p?token=abc", "2026-08-01T00:00:02.000Z");
    seed(rows, "inst:c", "repo", "boom", "2026-08-01T00:00:03.000Z");
    seed(rows, "inst:healthy", "repo", null, "2026-08-01T00:00:04.000Z");
    seed(rows, "inst:other-container", "other", "boom", "2026-08-01T00:00:05.000Z");
    seed(rows, "other-inst:a", "repo", "boom", "2026-08-01T00:00:06.000Z");

    const result = await new ListConnectorFailingDocuments({ documentStatusStore: store }).execute(TENANT, "inst", "repo", 2);

    expect(result.total).toBe(3);
    expect(result.documents.map((d) => d.sourceId)).toEqual(["inst:c", "inst:b"]);
    expect(result.documents[1]?.lastError).toBe("boom https://x.test/p");
    expect(result.documents[0]?.errorClass).toBe("persistent");
  });

  it("classifies the AGE concurrent-update family as transient", async () => {
    const { store, rows } = fakeDocumentStatusStore();
    seed(rows, "inst:a", "repo", "Entity failed to be updated: 3", "2026-08-01T00:00:01.000Z");
    const result = await new ListConnectorFailingDocuments({ documentStatusStore: store }).execute(TENANT, "inst", "repo", 10);
    expect(result.documents[0]?.errorClass).toBe("transient");
  });

  it("rejects a non-positive or non-integer limit and clamps an oversized one", async () => {
    const { store } = fakeDocumentStatusStore();
    const useCase = new ListConnectorFailingDocuments({ documentStatusStore: store });
    await expect(useCase.execute(TENANT, "inst", "repo", 0)).rejects.toBeInstanceOf(DocumentStatusLimitExceededError);
    await useCase.execute(TENANT, "inst", "repo", 500);
    expect(store.listFailingByContainer).toHaveBeenCalledWith(TENANT, "inst", "repo", 50);
  });
});
