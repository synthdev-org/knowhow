// Postgres-backed `OidcConfigRepository` implementation (architecture rule 3
// — naming convention: `domain` defines `OidcConfigRepository`, this adapter
// package provides `PgOidcConfigRepository`). Sole owner of
// `accounts.oidc_config` reads/writes (architecture rule 11).
//
// Every query below is a management-path operation (RLS-scoped via
// `withManagementConnection`, same as pg-user-repository.ts) — Phase 2 has
// no bootstrapping-resolution method on this port at all (unlike
// UserRepository's `findByEmail`), since nothing in this phase needs to look
// this table up before a tenant context exists.
//
// `client_secret_ciphertext` is deliberately NEVER part of any SELECT/
// RETURNING column list below that maps to the public `OidcConfig` type — a
// second, physical enforcement of R5 on top of `OidcConfig`'s own type shape
// (domain/oidc-config.ts's header comment): even a future bug that widened
// `mapOidcConfigRow` to read more fields off a row object could not leak the
// secret, because the secret is never fetched into that row object in the
// first place.

import { OidcConfigAlreadyExistsError, OidcConfigNotFoundError, OidcDomainTakenError, ValidationError } from "../../domain/errors.js";
import type { OidcConfig } from "../../domain/oidc-config.js";
import type {
  NewOidcConfigRecord,
  OidcConfigRepository,
  UpdateOidcConfigRecord,
} from "../../domain/oidc-config-repository.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool } from "./pg-pool.js";
import { isUniqueViolationError, withManagementConnection } from "./tenant-scoped.js";

interface OidcConfigRow {
  id: string;
  tenant_id: string;
  issuer: string;
  client_id: string;
  allowed_email_domain: string;
  sso_enforced: boolean;
  has_been_used_successfully: boolean;
  status: "active" | "disabled";
  created_at: string | Date;
  updated_at: string | Date;
}

/** The explicit, secret-excluding column list every query below selects/
 *  returns — see this file's header comment. */
const PUBLIC_COLUMNS =
  "id, tenant_id, issuer, client_id, allowed_email_domain, sso_enforced, has_been_used_successfully, status, created_at, updated_at";

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapOidcConfigRow(row: OidcConfigRow): OidcConfig {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    issuer: row.issuer,
    clientId: row.client_id,
    allowedEmailDomain: row.allowed_email_domain,
    ssoEnforced: row.sso_enforced,
    hasBeenUsedSuccessfully: row.has_been_used_successfully,
    status: row.status,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

const INSERT_SQL = `
  INSERT INTO accounts.oidc_config (tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain)
  VALUES ($1, $2, $3, $4, $5)
  RETURNING ${PUBLIC_COLUMNS}
`;

// $6 (ssoEnforced) is nullable — COALESCE preserves the stored value when the
// caller omits it (UpdateOidcConfigRecord.ssoEnforced's own doc comment).
// Saving re-enables a disabled row. A new issuer, client id, secret or domain
// (any case), or a re-enable,
// clears "tested" and enforcement in the same statement, whatever $6 says.
// Enforcement needs "tested" HERE: the app's check runs before discovery, so
// another save can clear the flag in between.
// Every column on the right-hand side is the row's OLD value.
// A secret is "new" when its ciphertext is not byte-identical to the stored one:
// UpdateOidcConfig sends the stored ciphertext back for an unchanged secret, so
// a concurrent secret change also makes it differ. A NULL $3 keeps the stored
// secret, and matches the row only while its issuer and client id are $1 and $2,
// so a concurrent save cannot pair that secret with another provider.
// accounts.citext's operators are not on the search_path, so fold case explicitly.
const OTHER_DOMAIN = "lower(allowed_email_domain::text) <> lower($4::text)";
const NEEDS_RETEST = `(issuer <> $1 OR client_id <> $2 OR ${OTHER_DOMAIN} OR COALESCE(client_secret_ciphertext <> $3, false) OR status = 'disabled')`;

// The row's enforcement before this write, locked so concurrent writes see each other's result.
// Only an active row was enforcing: a disabled one keeps its flag.
const PREVIOUS = (tenant: string) =>
  `WITH previous AS (SELECT sso_enforced AND status = 'active' AS was_enforced FROM accounts.oidc_config WHERE tenant_id = ${tenant} FOR UPDATE)`;

const UPDATE_SQL = `
  ${PREVIOUS("$5")}
  UPDATE accounts.oidc_config
  SET issuer = $1, client_id = $2, client_secret_ciphertext = COALESCE($3, client_secret_ciphertext), allowed_email_domain = $4::text,
      status = 'active',
      has_been_used_successfully = has_been_used_successfully AND NOT ${NEEDS_RETEST},
      sso_enforced = COALESCE($6, sso_enforced) AND has_been_used_successfully AND NOT ${NEEDS_RETEST},
      updated_at = now()
  FROM previous
  WHERE tenant_id = $5 AND ($3::bytea IS NOT NULL OR (issuer = $1 AND client_id = $2))
  RETURNING ${PUBLIC_COLUMNS}, was_enforced
`;

const DISABLE_SQL = `
  ${PREVIOUS("$1")}
  UPDATE accounts.oidc_config
  SET status = 'disabled', updated_at = now()
  FROM previous
  WHERE tenant_id = $1
  RETURNING was_enforced
`;

const FIND_BY_TENANT_SQL = `SELECT ${PUBLIC_COLUMNS} FROM accounts.oidc_config WHERE tenant_id = $1`;

// R7 — bootstrapping resolution (no tenant context yet). Since migration 0007
// the function returns only the domain's one active config.
const RESOLVE_BY_DOMAIN_SQL = `SELECT ${PUBLIC_COLUMNS} FROM accounts.resolve_oidc_config_by_domain($1)`;

const MARK_USED_SUCCESSFULLY_SQL =
  "UPDATE accounts.oidc_config SET has_been_used_successfully = true, updated_at = now() WHERE tenant_id = $1 AND issuer = $2 AND client_id = $3 AND lower(allowed_email_domain::text) = lower($4::text) AND client_secret_ciphertext = $5 AND has_been_used_successfully = false";

const FIND_CLIENT_SECRET_CIPHERTEXT_SQL =
  "SELECT client_secret_ciphertext FROM accounts.oidc_config WHERE tenant_id = $1";

/** Migration 0007's partial unique index — one active claim per domain. */
function isDomainTakenViolation(error: unknown): boolean {
  return isUniqueViolationError(error) && (error as { constraint?: unknown }).constraint === "oidc_config_active_domain_key";
}

export class PgOidcConfigRepository implements OidcConfigRepository {
  constructor(
    /** Only used by `findByAllowedDomain` (R7's bootstrapping resolution,
     *  no tenant context yet — mirrors `PgUserRepository`'s own
     *  `resolutionClient` + `pool` split). */
    private readonly resolutionClient: PgClient,
    private readonly pool: PgPool,
  ) {}

  async insert(input: NewOidcConfigRecord): Promise<OidcConfig> {
    try {
      return await withManagementConnection(this.pool, input.tenantId, async (client) => {
        const { rows } = await client.query<OidcConfigRow>(INSERT_SQL, [
          input.tenantId,
          input.issuer,
          input.clientId,
          input.clientSecretCiphertext,
          input.allowedEmailDomain,
        ]);
        const row = rows[0];
        if (!row) {
          throw new Error("accounts.oidc_config insert returned no row");
        }
        return mapOidcConfigRow(row);
      });
    } catch (error) {
      if (isDomainTakenViolation(error)) {
        throw new OidcDomainTakenError(input.allowedEmailDomain);
      }
      if (isUniqueViolationError(error)) {
        throw new OidcConfigAlreadyExistsError(input.tenantId);
      }
      throw error;
    }
  }

  async update(input: UpdateOidcConfigRecord): Promise<OidcConfig & { wasEnforced: boolean }> {
    try {
      return await withManagementConnection(this.pool, input.tenantId, async (client) => {
        const { rows } = await client.query<OidcConfigRow & { was_enforced: boolean }>(UPDATE_SQL, [
          input.issuer,
          input.clientId,
          input.clientSecretCiphertext,
          input.allowedEmailDomain,
          input.tenantId,
          input.ssoEnforced ?? null,
        ]);
        const row = rows[0];
        if (!row) {
          if (input.clientSecretCiphertext === null) {
            throw new ValidationError("clientSecret", "required: the configuration changed while saving");
          }
          throw new OidcConfigNotFoundError(input.tenantId);
        }
        return { ...mapOidcConfigRow(row), wasEnforced: row.was_enforced };
      });
    } catch (error) {
      if (isDomainTakenViolation(error)) {
        throw new OidcDomainTakenError(input.allowedEmailDomain);
      }
      throw error;
    }
  }

  async disable(tenantId: string): Promise<boolean> {
    return withManagementConnection(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<{ was_enforced: boolean }>(DISABLE_SQL, [tenantId]);
      if (!rows[0]) {
        throw new OidcConfigNotFoundError(tenantId);
      }
      return rows[0].was_enforced;
    });
  }

  async findByTenantId(tenantId: string): Promise<OidcConfig | null> {
    return withManagementConnection(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<OidcConfigRow>(FIND_BY_TENANT_SQL, [tenantId]);
      const row = rows[0];
      return row ? mapOidcConfigRow(row) : null;
    });
  }

  async findByAllowedDomain(domain: string): Promise<OidcConfig | null> {
    const { rows } = await this.resolutionClient.query<OidcConfigRow>(RESOLVE_BY_DOMAIN_SQL, [domain]);
    const row = rows[0];
    return row ? mapOidcConfigRow(row) : null;
  }

  async markUsedSuccessfully(tenantId: string, exchangedWith: { issuer: string; clientId: string; allowedEmailDomain: string; clientSecretCiphertext: Buffer }): Promise<void> {
    await withManagementConnection(this.pool, tenantId, async (client) => {
      await client.query(MARK_USED_SUCCESSFULLY_SQL, [tenantId, exchangedWith.issuer, exchangedWith.clientId, exchangedWith.allowedEmailDomain, exchangedWith.clientSecretCiphertext]);
    });
  }

  async findClientSecretCiphertext(tenantId: string): Promise<Buffer | null> {
    return withManagementConnection(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<{ client_secret_ciphertext: Buffer }>(FIND_CLIENT_SECRET_CIPHERTEXT_SQL, [tenantId]);
      return rows[0]?.client_secret_ciphertext ?? null;
    });
  }
}
