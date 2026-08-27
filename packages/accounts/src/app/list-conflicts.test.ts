// Unit test for ListConflicts (rule-testing rule 4 — faked ConflictAdmin
// port). spec-reconciliation.md decision 7: `read FactConflict` is granted
// to BOTH roles unconditionally (domain/authorization.ts) — informational,
// not a mutation. Mirrors get-license-status.test.ts's exact shape: no
// role-rejection test needed since both roles pass — proof that the
// `assertCan` gate is genuinely wired lives at the cheapest layer that can
// express it (domain/authorization.test.ts's full role/action/subject
// table, per rule-testing rule 9).

import { describe, expect, it } from "vitest";

import type { ConflictSummary } from "@knowhow/indexing";

import { ListConflicts } from "./list-conflicts.js";
import { TENANT_ID, fakeConflictAdmin } from "./test-support.js";

const summary: ConflictSummary = {
  id: "conflict-1",
  factA: { ref: { type: "chunk", id: "chunk-a" }, excerpt: "The API timeout is 30s." },
  factB: { ref: { type: "chunk", id: "chunk-b" }, excerpt: "The API timeout is 10s." },
  disposition: "unresolved",
  reasoning: "No explicit ordering between the two claims.",
  detectedAt: "2026-08-06T00:00:00.000Z",
  status: "active",
  resolvedAt: null,
};

describe("ListConflicts.execute", () => {
  it("delegates to the ConflictAdmin port for an admin acting user, returning its result verbatim", async () => {
    const conflictAdmin = fakeConflictAdmin({ listConflictsResult: { items: [summary], nextCursor: "next-1" } });
    const useCase = new ListConflicts({ conflictAdmin });

    await expect(
      useCase.execute({ actingRole: "admin", tenantId: TENANT_ID, limit: 20 }),
    ).resolves.toEqual({ items: [summary], nextCursor: "next-1" });
    expect(conflictAdmin.listConflictsCalls).toEqual([{ tenantId: TENANT_ID, disposition: undefined, status: undefined, limit: 20, cursor: undefined }]);
  });

  it("delegates to the ConflictAdmin port for a member acting user, passing filters through", async () => {
    const conflictAdmin = fakeConflictAdmin({ listConflictsResult: { items: [] } });
    const useCase = new ListConflicts({ conflictAdmin });

    await expect(
      useCase.execute({ actingRole: "member", tenantId: TENANT_ID, disposition: "supersede", status: "active", limit: 10, cursor: "cursor-1" }),
    ).resolves.toEqual({ items: [] });
    expect(conflictAdmin.listConflictsCalls).toEqual([
      { tenantId: TENANT_ID, disposition: "supersede", status: "active", limit: 10, cursor: "cursor-1" },
    ]);
  });
});
