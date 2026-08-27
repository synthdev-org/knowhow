// Postgres-backed `ConfluenceExportConfigStore` implementation (architecture
// rule 3 — domain defines `ConfluenceExportConfigStore`, this adapter
// package provides `PgConfluenceExportConfigStore`). Sole owner of
// `wiki.confluence_export_config` reads/writes (architecture rule 11).
//
// Uses the SAME (pool map, TenantResolver) resolve-then-acquire pattern
// every other wiki/ Postgres adapter uses (tenant-scoped.ts's
// `withTenantScopedConnection`) — this table lives in the SAME `wiki` schema
// as every other wiki/-owned table, so it is `db_target`-routed exactly like
// `wiki.tenant_config`/`wiki.page`, unlike `connectors/webhook`'s
// `webhook_container` (pinned to one fixed pool — see that adapter's own
// header comment for why THAT table is different).

import type { TenantResolver } from "@knowhow/tenancy";

import { ConfluenceExportConfigAlreadyExistsError, ConfluenceExportConfigNotFoundError } from "../../app/errors.js";
import {
  isExportLeaseActive,
  type ConfluenceExportConfig,
  type ConfluenceExportConfigStatus,
  type ConfluenceExportConfigStore,
  type InsertConfluenceExportConfigRecord,
  type UpdateConfluenceExportConfigRecord,
} from "../../domain/confluence-export-config.js";
import type { TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

interface ConfluenceExportConfigRow {
  tenant_id: string;
  base_url: string;
  space_key: string;
  root_page_id: string;
  // node-pg returns BYTEA columns as Buffer by default — no manual decoding
  // needed (mirrors PgWebhookContainerStore's identical note for
  // signing_secret_ciphertext).
  api_token_ciphertext: Buffer;
  status: ConfluenceExportConfigStatus;
  last_export_at: string | Date | null;
  last_export_error: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to
 *  ISO 8601 either way (same convention every other Postgres adapter in this
 *  repo already follows). */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toIsoOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIso(value);
}

function toConfluenceExportConfig(row: ConfluenceExportConfigRow): ConfluenceExportConfig {
  return {
    tenantId: row.tenant_id,
    baseUrl: row.base_url,
    spaceKey: row.space_key,
    rootPageId: row.root_page_id,
    apiTokenCiphertext: row.api_token_ciphertext,
    status: row.status,
    lastExportAt: toIsoOrNull(row.last_export_at),
    lastExportError: row.last_export_error,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

/** `wiki.confluence_export_config.tenant_id`'s primary-key violation code —
 *  a module-owned copy of the same check every other tenant-owning
 *  module's own Postgres adapter hand-rolls (architecture rule 5 — never
 *  imported from another module's internals; mirrors
 *  `accounts/adapters/postgres/tenant-scoped.ts`'s identical
 *  `isUniqueViolationError`). */
function isUniqueViolationError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code: unknown }).code === "23505";
}

const CONFLUENCE_EXPORT_CONFIG_COLUMNS = `tenant_id, base_url, space_key, root_page_id,
         api_token_ciphertext, status, last_export_at, last_export_error,
         created_at, updated_at`;

// `status` is explicitly written as 'active' here — NOT left to the column's
// own `DEFAULT 'disabled'` (migration's own header comment: that DEFAULT is
// a defense-in-depth fallback for any row ever created outside this one
// insert path, not this path's own intended resulting state).
// CreateConfluenceExportConfigInput.apiToken is REQUIRED (domain/
// confluence-export-config.ts's own header comment), so every row this
// method creates always starts with a real, presumably-valid credential —
// 'active' is therefore this insert's own correct resulting status, exactly
// as ConfluenceExportConfigAdmin.create's contract documents.
const INSERT_SQL = `
  INSERT INTO wiki.confluence_export_config (tenant_id, base_url, space_key, root_page_id, api_token_ciphertext, status)
  VALUES ($1, $2, $3, $4, $5, 'active')
  RETURNING ${CONFLUENCE_EXPORT_CONFIG_COLUMNS}
`;

// $6 (apiTokenCiphertext) is nullable-in-params-only (never in storage —
// the column itself is NOT NULL): COALESCE preserves the stored ciphertext
// when the caller omits it, the same "leave unchanged" contract
// UpdateConfluenceExportConfigRecord.apiTokenCiphertext's own doc comment
// declares (mirrors PgOidcConfigRepository's identical COALESCE use for
// ssoEnforced).
const UPDATE_SQL = `
  UPDATE wiki.confluence_export_config
  SET base_url = $2, space_key = $3, root_page_id = $4, status = $5,
      api_token_ciphertext = COALESCE($6, api_token_ciphertext), updated_at = now()
  WHERE tenant_id = $1
  RETURNING ${CONFLUENCE_EXPORT_CONFIG_COLUMNS}
`;

const DISABLE_SQL = `
  UPDATE wiki.confluence_export_config
  SET status = 'disabled', updated_at = now()
  WHERE tenant_id = $1
  RETURNING tenant_id
`;

const FIND_BY_TENANT_SQL = `SELECT ${CONFLUENCE_EXPORT_CONFIG_COLUMNS} FROM wiki.confluence_export_config WHERE tenant_id = $1`;

// Calls the SECURITY DEFINER function migrations/0008_create_confluence_
// export_config_active_tenant_ids_fn.sql defines, rather than a plain
// `SELECT ... WHERE status = 'active'` against the base table directly — the
// table is FORCE ROW LEVEL SECURITY (migrations/0006's own header comment),
// so an ordinary connection with no `app.tenant_id` set (this method's own
// nature — it must see every tenant's row, not one tenant's) would have the
// `tenant_isolation` policy match zero rows, or error outright, exactly like
// this migration's own header comment and PgTenantStateAuditor's identical
// precedent (packages/licensing/src/adapters/postgres/
// postgres-tenant-state-auditor.ts) both document. Function-owner privilege
// is what legitimately bypasses RLS here, not caller privilege.
const LIST_ACTIVE_TENANT_IDS_SQL = `SELECT tenant_id FROM wiki.confluence_export_config_active_tenant_ids()`;

// Atomic claim (ConfluenceExportConfigStore.claimExportLease's own doc
// comment) — an UPDATE, not a SELECT, mirroring
// CLAIM_DUE_MANIFEST_RECONCILIATION_SQL's identical shape
// (packages/connectors/runtime/src/adapters/postgres/
// pg-manifest-reconciliation-store.ts): only a currently-active row whose
// lease is unheld ($3, NULL) or expired ($2 - leaseDurationMs, computed by
// the caller and passed as $3) is claimed.
const CLAIM_EXPORT_LEASE_SQL = `
  UPDATE wiki.confluence_export_config
  SET export_claimed_at = $2
  WHERE tenant_id = $1 AND status = 'active' AND (export_claimed_at IS NULL OR export_claimed_at < $3)
  RETURNING ${CONFLUENCE_EXPORT_CONFIG_COLUMNS}
`;

// Compare-and-swap release (ConfluenceExportConfigStore.releaseExportLease's
// own doc comment) — the WHERE's export_claimed_at = $2 fencing check is
// what makes this safe against a run whose lease already expired and was
// reclaimed by someone else: the UPDATE matches zero rows and silently
// releases nothing, rather than clobbering the new claimant's active lease.
const RELEASE_EXPORT_LEASE_SQL = `
  UPDATE wiki.confluence_export_config
  SET export_claimed_at = NULL
  WHERE tenant_id = $1 AND export_claimed_at = $2
`;

const READ_EXPORT_CLAIMED_AT_SQL = `SELECT export_claimed_at FROM wiki.confluence_export_config WHERE tenant_id = $1`;

const RECORD_EXPORT_RESULT_SQL = `
  UPDATE wiki.confluence_export_config
  SET last_export_at = $2, last_export_error = $3, updated_at = now()
  WHERE tenant_id = $1
`;

export class PgConfluenceExportConfigStore implements ConfluenceExportConfigStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  async insert(input: InsertConfluenceExportConfigRecord): Promise<ConfluenceExportConfig> {
    try {
      return await withTenantScopedConnection(this.pools, this.tenantResolver, input.tenantId, async (client) => {
        const { rows } = await client.query<ConfluenceExportConfigRow>(INSERT_SQL, [
          input.tenantId,
          input.baseUrl,
          input.spaceKey,
          input.rootPageId,
          input.apiTokenCiphertext,
        ]);
        const inserted = rows[0];
        if (!inserted) {
          throw new Error("wiki.confluence_export_config insert returned no row");
        }
        return toConfluenceExportConfig(inserted);
      });
    } catch (error) {
      if (isUniqueViolationError(error)) {
        throw new ConfluenceExportConfigAlreadyExistsError(input.tenantId);
      }
      throw error;
    }
  }

  async update(input: UpdateConfluenceExportConfigRecord): Promise<ConfluenceExportConfig> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, input.tenantId, async (client) => {
      const { rows } = await client.query<ConfluenceExportConfigRow>(UPDATE_SQL, [
        input.tenantId,
        input.baseUrl,
        input.spaceKey,
        input.rootPageId,
        input.status,
        input.apiTokenCiphertext ?? null,
      ]);
      const updated = rows[0];
      if (!updated) {
        throw new ConfluenceExportConfigNotFoundError(input.tenantId);
      }
      return toConfluenceExportConfig(updated);
    });
  }

  async disable(tenantId: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ tenant_id: string }>(DISABLE_SQL, [tenantId]);
      if (rows.length === 0) {
        throw new ConfluenceExportConfigNotFoundError(tenantId);
      }
    });
  }

  async findByTenantId(tenantId: string): Promise<ConfluenceExportConfig | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<ConfluenceExportConfigRow>(FIND_BY_TENANT_SQL, [tenantId]);
      const found = rows[0];
      return found ? toConfluenceExportConfig(found) : null;
    });
  }

  /**
   * Deliberately does NOT go through `withTenantScopedConnection` — there is
   * no single `tenantId` here to resolve/route by `db_target` (this is a
   * genuinely cross-tenant read, domain/confluence-export-config.ts's own
   * doc comment on this method). Runs directly against the fixed default
   * pool, same wiring convention `PgTenantLister`/`PostgresTenantStateAuditor`
   * already use for their own single-fixed-pool cross-tenant reads — see
   * this class's own header comment for why this table is otherwise
   * `db_target`-routed like every other wiki/ table; that routing has no
   * meaning for a query that must see every tenant at once regardless of
   * which pool its row physically lives in.
   */
  async listActiveTenantIds(): Promise<readonly string[]> {
    const client = await this.pools.default.connect();
    try {
      const { rows } = await client.query<{ tenant_id: string }>(LIST_ACTIVE_TENANT_IDS_SQL);
      return rows.map((row) => row.tenant_id);
    } finally {
      client.release();
    }
  }

  async claimExportLease(tenantId: string, claimedAt: string, leaseDurationMs: number): Promise<ConfluenceExportConfig | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const staleBefore = new Date(new Date(claimedAt).getTime() - leaseDurationMs).toISOString();
      const { rows } = await client.query<ConfluenceExportConfigRow>(CLAIM_EXPORT_LEASE_SQL, [tenantId, claimedAt, staleBefore]);
      const claimed = rows[0];
      return claimed ? toConfluenceExportConfig(claimed) : null;
    });
  }

  async releaseExportLease(tenantId: string, claimedAt: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      await client.query(RELEASE_EXPORT_LEASE_SQL, [tenantId, claimedAt]);
    });
  }

  async hasActiveLease(tenantId: string, asOf: string, leaseDurationMs: number): Promise<boolean> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      const { rows } = await client.query<{ export_claimed_at: string | Date | null }>(READ_EXPORT_CLAIMED_AT_SQL, [tenantId]);
      const raw = rows[0]?.export_claimed_at ?? null;
      const exportClaimedAt = raw === null ? null : toIso(raw);
      return isExportLeaseActive(exportClaimedAt, new Date(asOf), leaseDurationMs);
    });
  }

  async recordExportResult(tenantId: string, lastExportAt: string, lastExportError: string | null): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantId, async (client) => {
      await client.query(RECORD_EXPORT_RESULT_SQL, [tenantId, lastExportAt, lastExportError]);
    });
  }
}
