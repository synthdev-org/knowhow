// Unit majority for PostgresDeploymentLicenseStore (rule-testing rule 1 —
// new logic requires a unit test in the same change). Exercises read()'s
// row-mapping (snake_case SQL columns -> the camelCase
// PersistedDeploymentState DTO, timestamptz strings -> Date) and its
// zero-rows -> null path — the "no row exists yet" signal
// RefreshLicenseState needs (see domain/deployment-license-store.ts's
// header comment) — against a faked PgClient (rule-testing rule 4: fakes/
// mocks only at ports), never a real Postgres connection. Also asserts
// write()'s exact SQL/params (the interaction itself is the contract here,
// same carve-out identity's pg-api-key-store.test.ts documents: this
// adapter's entire job is translating a PersistedDeploymentState into the
// right upsert SQL/params pair sent through the PgClient port).

import { describe, expect, it } from "vitest";

import type { PersistedDeploymentState } from "../../domain/deployment-license-store.js";
import type { PgClient } from "./pg-client.js";
import { PostgresDeploymentLicenseStore } from "./postgres-deployment-license-store.js";

function fakeClient(rows: unknown[]): PgClient {
  return {
    query: async () => ({ rows: rows as never[] }),
  };
}

function capturingClient(rows: unknown[]): {
  client: PgClient;
  calls: { sql: string; params: unknown[] | undefined }[];
} {
  const calls: { sql: string; params: unknown[] | undefined }[] = [];
  const client: PgClient = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: rows as never[] };
    },
  };
  return { client, calls };
}

const SAMPLE_STATE: PersistedDeploymentState = {
  licenseToken: "token-abc",
  licenseId: "license-1",
  instanceId: "11111111-1111-1111-1111-111111111111",
  notValidSince: new Date("2026-01-01T00:00:00.000Z"),
  notValidReason: "expired",
  highestObservedAt: new Date("2026-08-01T00:00:00.000Z"),
  stateIntegrityTag: "tag-abc",
  lastPhoneHomeAt: new Date("2026-07-25T00:00:00.000Z"),
  lastPhoneHomeResult: "active",
};

describe("PostgresDeploymentLicenseStore.read", () => {
  it("returns null when the deployment_state table has no row (first-ever boot)", async () => {
    const store = new PostgresDeploymentLicenseStore(fakeClient([]));

    await expect(store.read()).resolves.toBeNull();
  });

  it("maps a resolved row's snake_case columns to the camelCase PersistedDeploymentState shape", async () => {
    const store = new PostgresDeploymentLicenseStore(
      fakeClient([
        {
          license_token: "token-abc",
          license_id: "license-1",
          instance_id: "11111111-1111-1111-1111-111111111111",
          not_valid_since: "2026-01-01T00:00:00.000Z",
          not_valid_reason: "expired",
          highest_observed_at: "2026-08-01T00:00:00.000Z",
          state_integrity_tag: "tag-abc",
          last_phone_home_at: "2026-07-25T00:00:00.000Z",
          last_phone_home_result: "active",
        },
      ]),
    );

    await expect(store.read()).resolves.toEqual(SAMPLE_STATE);
  });

  it("maps nullable timestamp/reason/result columns through as null (valid, never phoned home yet)", async () => {
    const store = new PostgresDeploymentLicenseStore(
      fakeClient([
        {
          license_token: "token-abc",
          license_id: "license-1",
          instance_id: "11111111-1111-1111-1111-111111111111",
          not_valid_since: null,
          not_valid_reason: null,
          highest_observed_at: "2026-08-01T00:00:00.000Z",
          state_integrity_tag: "tag-abc",
          last_phone_home_at: null,
          last_phone_home_result: null,
        },
      ]),
    );

    await expect(store.read()).resolves.toEqual({
      licenseToken: "token-abc",
      licenseId: "license-1",
      instanceId: "11111111-1111-1111-1111-111111111111",
      notValidSince: null,
      notValidReason: null,
      highestObservedAt: new Date("2026-08-01T00:00:00.000Z"),
      stateIntegrityTag: "tag-abc",
      lastPhoneHomeAt: null,
      lastPhoneHomeResult: null,
    });
  });
});

describe("PostgresDeploymentLicenseStore.write", () => {
  it("sends a singleton-row upsert with every field bound in order, never a bare INSERT", async () => {
    const { client, calls } = capturingClient([]);
    const store = new PostgresDeploymentLicenseStore(client);

    await store.write(SAMPLE_STATE);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("INSERT INTO licensing.deployment_state");
    expect(calls[0]?.sql).toContain("ON CONFLICT (id) DO UPDATE SET");
    expect(calls[0]?.params).toEqual([
      SAMPLE_STATE.licenseToken,
      SAMPLE_STATE.licenseId,
      SAMPLE_STATE.instanceId,
      SAMPLE_STATE.notValidSince,
      SAMPLE_STATE.notValidReason,
      SAMPLE_STATE.highestObservedAt,
      SAMPLE_STATE.stateIntegrityTag,
      SAMPLE_STATE.lastPhoneHomeAt,
      SAMPLE_STATE.lastPhoneHomeResult,
    ]);
  });
});
