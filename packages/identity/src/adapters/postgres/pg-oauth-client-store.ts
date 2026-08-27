// Postgres-backed implementation of BOTH OAuthClientStore (resolve-time
// read + best-effort verification-failure write) and OAuthClientWriter
// (registration-time insert) — one class, two narrow domain-owned
// interfaces (architecture rule 14), same "one class, two interfaces"
// shape as JwksOAuthTokenVerifier. docs/plans/plan-oidc-machine-
// credentials.md Phase 1.
//
// findByIssuerAndClientId goes through the identity.resolve_oauth_client
// SECURITY DEFINER function (migrations/0004_oauth_client.sql), never a
// direct SELECT on identity.oauth_client — the resolution DB role has no
// direct SELECT grant on the base table, only EXECUTE on this function
// (mirrors PgApiKeyStore's/PgWebhookTokenStore's own rationale exactly).
//
// insert (OAuthClientWriter) is the MANAGEMENT path — runs under ordinary
// base-table RLS via withTenantConnection (SET LOCAL app.tenant_id + INSERT
// + COMMIT, same as PgApiKeyIssuer) and maps a UNIQUE(issuer, client_id)
// violation to a typed conflict outcome rather than letting the raw
// Postgres error escape this adapter.
//
// recordVerificationFailure is a plain, best-effort UPDATE (not routed
// through the SECURITY DEFINER function — see 0004_oauth_client.sql's own
// comment on why) — a failed update here is caught and swallowed by
// OAuthResolver's own .catch(() => {}), never surfaced as a resolution
// failure. Like insert(), it runs under withTenantConnection (SET LOCAL
// app.tenant_id) — identity.oauth_client carries FORCE ROW LEVEL SECURITY,
// so a bare UPDATE on an unscoped connection throws "unrecognized
// configuration parameter" on any connection actually subject to that
// policy (code-review finding).
//
// findByIssuerAndClientId runs through resolve-with-role.ts's shared
// resolveWithRole helper (also used by PgApiKeyStore/PgWebhookTokenStore) —
// the mechanism that makes infra/ansible/roles/knowhow/templates/grant-
// identity-resolution.sql.j2's EXECUTE-only/no-SELECT grant structurally
// meaningful (without switching into the role, the connection's ordinary,
// broader-privileged role never actually exercises that restriction). Falls
// back to the connection's ordinary role — logged, never thrown — when that
// role hasn't been provisioned (SQLSTATE 22023, invalid_parameter_value —
// see resolve-with-role.ts's own comment for why it's this code, not the
// more intuitive 42704 undefined_object): local
// dev/CI Postgres instances only ever run this package's own migrations,
// never infra/ansible's role-provisioning playbook, so failing closed here
// would break oauth resolution everywhere except a real ansible-managed
// deployment.
//
// identity/'s own adapters are wired at the composition root to exactly one
// fixed connection/pool (the default pool), never routed through a
// db_target — that wiring choice lives in apps/server's composition root,
// not here.

import type { Counter } from "../../app/metrics-counter.js";
import { canonicalizeIssuer } from "../../domain/oauth-client.js";
import type { OAuthClientRecord, OAuthClientStatus, RegisterOAuthClientInput } from "../../domain/oauth-client.js";
import type { OAuthClientStore } from "../../domain/oauth-client-store.js";
import type { RegisterOutcome } from "../../domain/oauth-client-registrar.js";
import type { OAuthClientWriter } from "../../domain/oauth-client-writer.js";
import type { AccessLevel } from "../../domain/principal.js";
import { toIso } from "./iso-timestamp.js";
import type { PgPool } from "./pg-pool.js";
import { resolveWithRole } from "./resolve-with-role.js";
import { withTenantConnection } from "./tenant-scoped.js";

/** Postgres's SQLSTATE for unique_violation. */
const UNIQUE_VIOLATION_SQLSTATE = "23505";

interface ResolveOAuthClientRow {
  id: string;
  tenant_id: string;
  access_level: AccessLevel;
  status: OAuthClientStatus;
  created_at: string | Date;
  updated_at: string | Date;
}

interface InsertedOAuthClientRow {
  id: string;
  tenant_id: string;
  issuer: string;
  client_id: string;
  access_level: AccessLevel;
  status: OAuthClientStatus;
  created_at: string | Date;
  updated_at: string | Date;
}

const RESOLVE_OAUTH_CLIENT_SQL = "SELECT * FROM identity.resolve_oauth_client($1, $2)";

const RECORD_VERIFICATION_FAILURE_SQL = `
  UPDATE identity.oauth_client
  SET last_verification_error = $2, last_verification_error_at = now()
  WHERE id = $1
`;

const INSERT_OAUTH_CLIENT_SQL = `
  INSERT INTO identity.oauth_client (tenant_id, issuer, client_id, access_level)
  VALUES ($1, $2, $3, $4)
  RETURNING id, tenant_id, issuer, client_id, access_level, status, created_at, updated_at
`;

function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === UNIQUE_VIOLATION_SQLSTATE;
}

export class PgOAuthClientStore implements OAuthClientStore, OAuthClientWriter {
  constructor(
    private readonly pool: PgPool,
    private readonly roleFallbackCounter?: Counter,
  ) {}

  async findByIssuerAndClientId(issuer: string, clientId: string): Promise<OAuthClientRecord | null> {
    const canonicalIssuer = canonicalizeIssuer(issuer);
    const rows = await resolveWithRole<ResolveOAuthClientRow>(this.pool, RESOLVE_OAUTH_CLIENT_SQL, [canonicalIssuer, clientId], {
      roleFallbackCounter: this.roleFallbackCounter,
    });
    const row = rows[0];
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      tenantId: row.tenant_id,
      // issuer/clientId are the (already-matched) input values, not
      // re-read from the row — the SECURITY DEFINER function's own
      // RETURNS TABLE deliberately omits them (0004_oauth_client.sql).
      issuer: canonicalIssuer,
      clientId,
      accessLevel: row.access_level,
      status: row.status,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  async recordVerificationFailure(id: string, tenantId: string, error: string): Promise<void> {
    await withTenantConnection(this.pool, tenantId, async (client) => {
      await client.query(RECORD_VERIFICATION_FAILURE_SQL, [id, error]);
    });
  }

  async insert(input: RegisterOAuthClientInput): Promise<RegisterOutcome> {
    const canonicalIssuer = canonicalizeIssuer(input.issuer);

    try {
      const row = await withTenantConnection(this.pool, input.tenantId, async (client) => {
        const { rows } = await client.query<InsertedOAuthClientRow>(INSERT_OAUTH_CLIENT_SQL, [
          input.tenantId,
          canonicalIssuer,
          input.clientId,
          input.accessLevel,
        ]);
        const inserted = rows[0];
        if (!inserted) {
          throw new Error("identity.oauth_client insert returned no row");
        }
        return inserted;
      });

      return {
        ok: true,
        record: {
          id: row.id,
          tenantId: row.tenant_id,
          issuer: row.issuer,
          clientId: row.client_id,
          accessLevel: row.access_level,
          status: row.status,
          createdAt: toIso(row.created_at),
          updatedAt: toIso(row.updated_at),
        },
      };
    } catch (err) {
      if (isUniqueViolation(err)) {
        return { ok: false, reason: "conflict" };
      }
      throw err;
    }
  }
}
