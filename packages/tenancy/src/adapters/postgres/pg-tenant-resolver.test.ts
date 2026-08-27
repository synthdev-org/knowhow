// Unit majority for tenancy/ (docs/plans/plan-phase-1.md "1. tenancy/"
// Tests): resolve() against a faked `PgClient` — the port boundary
// (rule-testing rule 4) — never a real Postgres connection. Covers all four
// outcomes the plan names explicitly (found+default, found+override,
// suspended, not-found) plus the `offboarding` branch, which is a distinct
// reachable `reason` in `TenantResolution` and therefore needs its own case
// under rule-testing rule 1 ("new logic requires a unit test... no
// exceptions for small functions with a branch").

import { describe, expect, it } from "vitest";

import { PgTenantResolver } from "./pg-tenant-resolver.js";
import type { PgClient } from "./pg-client.js";

function fakeClient(rows: unknown[]): PgClient {
  return {
    query: async () => ({ rows: rows as never[] }),
  };
}

describe("PgTenantResolver.resolve", () => {
  it("resolves an active tenant with no db_target override to the default pool", async () => {
    const resolver = new PgTenantResolver(fakeClient([{ status: "active", db_target: null }]));

    await expect(resolver.resolve("11111111-1111-1111-1111-111111111111")).resolves.toEqual({
      ok: true,
      dbTarget: null,
    });
  });

  it("resolves an active tenant with a db_target override to that routing key", async () => {
    const resolver = new PgTenantResolver(
      fakeClient([{ status: "active", db_target: "acme-dedicated" }]),
    );

    await expect(resolver.resolve("22222222-2222-2222-2222-222222222222")).resolves.toEqual({
      ok: true,
      dbTarget: "acme-dedicated",
    });
  });

  it("refuses to resolve a suspended tenant", async () => {
    const resolver = new PgTenantResolver(fakeClient([{ status: "suspended", db_target: null }]));

    await expect(resolver.resolve("33333333-3333-3333-3333-333333333333")).resolves.toEqual({
      ok: false,
      reason: "suspended",
    });
  });

  it("refuses to resolve an offboarding tenant", async () => {
    const resolver = new PgTenantResolver(
      fakeClient([{ status: "offboarding", db_target: null }]),
    );

    await expect(resolver.resolve("44444444-4444-4444-4444-444444444444")).resolves.toEqual({
      ok: false,
      reason: "offboarding",
    });
  });

  it("reports not_found when no row matches", async () => {
    const resolver = new PgTenantResolver(fakeClient([]));

    await expect(resolver.resolve("55555555-5555-5555-5555-555555555555")).resolves.toEqual({
      ok: false,
      reason: "not_found",
    });
  });
});
