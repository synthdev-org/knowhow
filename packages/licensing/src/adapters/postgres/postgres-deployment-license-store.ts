import type { DeploymentLicenseStore, PersistedDeploymentState } from "../../domain/deployment-license-store.js";
import type { PgClient } from "./pg-client.js";

// Row shape as it comes back from Postgres — snake_case columns, timestamptz
// columns as ISO strings (node-pg's default parsing), never exposed past
// this file (architecture rule 4 — no framework/DB shapes crossing into
// domain). Mapped to `PersistedDeploymentState` in `mapRow` below.
interface DeploymentStateRow {
  license_token: string | null;
  license_id: string | null;
  instance_id: string;
  not_valid_since: string | null;
  not_valid_reason: PersistedDeploymentState["notValidReason"];
  highest_observed_at: string;
  state_integrity_tag: string;
  last_phone_home_at: string | null;
  last_phone_home_result: PersistedDeploymentState["lastPhoneHomeResult"];
}

function mapRow(row: DeploymentStateRow): PersistedDeploymentState {
  return {
    licenseToken: row.license_token,
    licenseId: row.license_id,
    instanceId: row.instance_id,
    notValidSince: row.not_valid_since === null ? null : new Date(row.not_valid_since),
    notValidReason: row.not_valid_reason,
    highestObservedAt: new Date(row.highest_observed_at),
    stateIntegrityTag: row.state_integrity_tag,
    lastPhoneHomeAt: row.last_phone_home_at === null ? null : new Date(row.last_phone_home_at),
    lastPhoneHomeResult: row.last_phone_home_result,
  };
}

// Sole implementation of DeploymentLicenseStore (domain/deployment-license-store.ts),
// backing `licensing.deployment_state`'s singleton row (spec-licensing.md
// Schema/Ports). Always pinned to the composition root's "default" pool —
// this table is never db_target-routed (there is exactly one deployment
// per self-hosted install, not one per tenant) — which pool that is is a
// wiring concern owned by the composition root, not this adapter.
export class PostgresDeploymentLicenseStore implements DeploymentLicenseStore {
  constructor(private readonly db: PgClient) {}

  async read(): Promise<PersistedDeploymentState | null> {
    const result = await this.db.query<DeploymentStateRow>(
      "SELECT license_token, license_id, instance_id, not_valid_since, not_valid_reason, " +
        "highest_observed_at, state_integrity_tag, last_phone_home_at, last_phone_home_result " +
        "FROM licensing.deployment_state WHERE id = true",
    );

    const row = result.rows[0];
    return row === undefined ? null : mapRow(row);
  }

  // Always an UPSERT on the fixed singleton key — never a bare INSERT — so
  // the CHECK(id)/PRIMARY KEY constraint backstop is never hit as a normal-
  // path duplicate-key error (see migration 0001's header comment).
  async write(state: PersistedDeploymentState): Promise<void> {
    await this.db.query(
      `INSERT INTO licensing.deployment_state (
         id, license_token, license_id, instance_id, not_valid_since, not_valid_reason,
         highest_observed_at, state_integrity_tag, last_phone_home_at, last_phone_home_result, updated_at
       ) VALUES (true, $1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (id) DO UPDATE SET
         license_token = EXCLUDED.license_token,
         license_id = EXCLUDED.license_id,
         instance_id = EXCLUDED.instance_id,
         not_valid_since = EXCLUDED.not_valid_since,
         not_valid_reason = EXCLUDED.not_valid_reason,
         highest_observed_at = EXCLUDED.highest_observed_at,
         state_integrity_tag = EXCLUDED.state_integrity_tag,
         last_phone_home_at = EXCLUDED.last_phone_home_at,
         last_phone_home_result = EXCLUDED.last_phone_home_result,
         updated_at = now()`,
      [
        state.licenseToken,
        state.licenseId,
        state.instanceId,
        state.notValidSince,
        state.notValidReason,
        state.highestObservedAt,
        state.stateIntegrityTag,
        state.lastPhoneHomeAt,
        state.lastPhoneHomeResult,
      ],
    );
  }
}
