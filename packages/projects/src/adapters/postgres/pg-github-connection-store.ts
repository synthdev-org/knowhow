// Sole reader/writer of `github_connection` and `github_connect_state` (rule 11), plus the sealed-secret listing
// `RewrapSecrets` needs over this module's three sealed columns. Every method is tenant-scoped through RLS.
// Nothing here returns a plaintext secret; sealed values come back only through the three `getSealed*`/`list` methods.

import type { TenantResolver } from "@knowhow/tenancy";

import { ValidationError } from "../../domain/errors.js";
import type { ConnectState, GithubConnection, GithubConnectionStore, NewGithubConnection } from "../../domain/github.js";
import { SOURCE_SECRET_KIND, type SealedSecret, type SealedSecretRef, type SealedSecretStore, type SecretKind } from "../../domain/secrets.js";
import type { PgPoolClient, TenantPoolMap } from "./pg-pool.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

export interface PgGithubConnectionStoreDeps {
  readonly pools: TenantPoolMap;
  readonly tenantResolver: TenantResolver;
}

interface ConnectionRow {
  tenant_id: string;
  id: string;
  account_login: string;
  account_type: GithubConnection["accountType"];
  app_slug: string;
  installation_id: string | number | null;
  status: GithubConnection["status"];
  created_at: Date | string;
}

const COLUMNS = "tenant_id, id, account_login, account_type, app_slug, installation_id, status, created_at";
const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

function toConnection(row: ConnectionRow): GithubConnection {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    accountLogin: row.account_login,
    accountType: row.account_type,
    appSlug: row.app_slug,
    ...(row.installation_id === null ? {} : { installationId: Number(row.installation_id) }),
    status: row.status,
    createdAt: iso(row.created_at),
  };
}

function translateUnique(error: unknown): never {
  const e = error as { code?: string; constraint?: string };
  if (e?.code === "23505") {
    if (e.constraint === "uq_github_connection_account") throw new ValidationError("account", "this GitHub account is already connected", "duplicate");
    if (e.constraint === "uq_github_connection_installation") throw new ValidationError("installation_id", "this installation is already bound", "duplicate");
  }
  throw error;
}

export class PgGithubConnectionStore implements GithubConnectionStore {
  constructor(private readonly deps: PgGithubConnectionStoreDeps) {}

  private scoped<T>(tenantId: string, fn: (client: PgPoolClient) => Promise<T>): Promise<T> {
    return withTenantScopedConnection(this.deps.pools, this.deps.tenantResolver, tenantId, fn);
  }

  create: GithubConnectionStore["create"] = (c: NewGithubConnection) =>
    this.scoped(c.tenantId, async (client) => {
      try {
        const { rows } = await client.query<ConnectionRow>(
          "INSERT INTO github_connection (tenant_id, id, account_login, account_type, app_id, app_slug, client_id, sealed_private_key, sealed_client_secret) " +
            `VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) RETURNING ${COLUMNS}`,
          [c.tenantId, c.id, c.accountLogin, c.accountType, c.appId, c.appSlug, c.clientId, JSON.stringify(c.sealedPrivateKey), JSON.stringify(c.sealedClientSecret)],
        );
        return toConnection(rows[0]!);
      } catch (error) {
        return translateUnique(error);
      }
    });

  get: GithubConnectionStore["get"] = (tenantId, id) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<ConnectionRow>(`SELECT ${COLUMNS} FROM github_connection WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
      return rows[0] ? toConnection(rows[0]) : undefined;
    });

  list: GithubConnectionStore["list"] = (tenantId) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<ConnectionRow>(`SELECT ${COLUMNS} FROM github_connection WHERE tenant_id = $1 ORDER BY lower(account_login)`, [tenantId]);
      return rows.map(toConnection);
    });

  findByAccount: GithubConnectionStore["findByAccount"] = (tenantId, accountLogin) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<ConnectionRow>(`SELECT ${COLUMNS} FROM github_connection WHERE tenant_id = $1 AND lower(account_login) = lower($2)`, [tenantId, accountLogin]);
      return rows[0] ? toConnection(rows[0]) : undefined;
    });

  getAppIds: GithubConnectionStore["getAppIds"] = (tenantId, id) =>
    this.scoped(tenantId, async (client) => {
      const { rows } = await client.query<{ app_id: string | number; client_id: string }>("SELECT app_id, client_id FROM github_connection WHERE tenant_id = $1 AND id = $2", [tenantId, id]);
      return rows[0] ? { appId: Number(rows[0].app_id), clientId: rows[0].client_id } : undefined;
    });

  private sealedColumn(column: "sealed_private_key" | "sealed_client_secret") {
    return (tenantId: string, id: string) =>
      this.scoped(tenantId, async (client) => {
        const { rows } = await client.query<Record<string, SealedSecret>>(`SELECT ${column} FROM github_connection WHERE tenant_id = $1 AND id = $2`, [tenantId, id]);
        return rows[0]?.[column];
      });
  }

  getSealedPrivateKey: GithubConnectionStore["getSealedPrivateKey"] = this.sealedColumn("sealed_private_key");
  getSealedClientSecret: GithubConnectionStore["getSealedClientSecret"] = this.sealedColumn("sealed_client_secret");

  bindInstallation: GithubConnectionStore["bindInstallation"] = (tenantId, id, installationId) =>
    this.scoped(tenantId, async (client) => {
      try {
        const { rows } = await client.query<ConnectionRow>(
          `UPDATE github_connection SET installation_id = $3, status = 'connected', updated_at = now() WHERE tenant_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
          [tenantId, id, installationId],
        );
        if (!rows[0]) throw new ValidationError("connection", "does not exist");
        return toConnection(rows[0]);
      } catch (error) {
        return translateUnique(error);
      }
    });

  markRevoked: GithubConnectionStore["markRevoked"] = (tenantId, id) =>
    this.scoped(tenantId, async (client) => {
      await client.query("UPDATE github_connection SET status = 'revoked', updated_at = now() WHERE tenant_id = $1 AND id = $2", [tenantId, id]);
    });

  delete: GithubConnectionStore["delete"] = (tenantId, id) =>
    this.scoped(tenantId, async (client) => {
      await client.query("DELETE FROM github_connection WHERE tenant_id = $1 AND id = $2", [tenantId, id]);
    });

  saveState: GithubConnectionStore["saveState"] = (tenantId, stateHash, sessionId, state: ConnectState, expiresAt) =>
    this.scoped(tenantId, async (client) => {
      // expired states are dead weight: clear them as we go, so the table never grows without bound
      await client.query("DELETE FROM github_connect_state WHERE tenant_id = $1 AND expires_at < now()", [tenantId]);
      await client.query(
        "INSERT INTO github_connect_state (tenant_id, state_hash, session_id, purpose, account_login, account_type, connection_id, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [tenantId, stateHash, sessionId, state.purpose, state.accountLogin, state.accountType, state.connectionId ?? null, expiresAt],
      );
    });

  consumeState: GithubConnectionStore["consumeState"] = (tenantId, stateHash, sessionId, purpose, now) =>
    this.scoped(tenantId, async (client) => {
      // One statement: whoever deletes the row owns the state, so a replay or a parallel use finds nothing.
      const { rows } = await client.query<{ purpose: ConnectState["purpose"]; account_login: string; account_type: ConnectState["accountType"]; connection_id: string | null }>(
        "DELETE FROM github_connect_state WHERE tenant_id = $1 AND state_hash = $2 AND session_id = $3 AND purpose = $4 AND expires_at > $5 " +
          "RETURNING purpose, account_login, account_type, connection_id",
        [tenantId, stateHash, sessionId, purpose, now],
      );
      const row = rows[0];
      return row ? { purpose: row.purpose, accountLogin: row.account_login, accountType: row.account_type, ...(row.connection_id ? { connectionId: row.connection_id } : {}) } : undefined;
    });

  // --- SealedSecretStore (RewrapSecrets) ---

  async listSealed(tenantId: string): Promise<readonly SealedSecretRef[]> {
    return this.scoped(tenantId, async (client) => {
      const conns = await client.query<{ id: string; sealed_private_key: SealedSecret; sealed_client_secret: SealedSecret }>(
        "SELECT id, sealed_private_key, sealed_client_secret FROM github_connection WHERE tenant_id = $1",
        [tenantId],
      );
      // no kind column: the kind of a row comes from its source's type (a source without a known kind is skipped, never mislabelled)
      const pats = await client.query<{ source_id: string; source: string; sealed: SealedSecret }>(
        "SELECT s.source_id, p.source, s.sealed FROM project_source_secret s JOIN project_source p ON p.tenant_id = s.tenant_id AND p.id = s.source_id WHERE s.tenant_id = $1",
        [tenantId],
      );
      return [
        ...conns.rows.flatMap((r): SealedSecretRef[] => [
          { kind: "github_app_private_key", recordId: r.id, sealed: r.sealed_private_key },
          { kind: "github_app_client_secret", recordId: r.id, sealed: r.sealed_client_secret },
        ]),
        ...pats.rows.flatMap((r): SealedSecretRef[] => {
          const kind = SOURCE_SECRET_KIND[r.source];
          return kind ? [{ kind, recordId: r.source_id, sealed: r.sealed }] : [];
        }),
      ];
    });
  }

  async replace(tenantId: string, ref: { kind: SecretKind; recordId: string }, previous: SealedSecret, next: SealedSecret): Promise<boolean> {
    const target = {
      github_app_private_key: ["github_connection", "sealed_private_key", "id"],
      github_app_client_secret: ["github_connection", "sealed_client_secret", "id"],
      github_pat: ["project_source_secret", "sealed", "source_id"],
      confluence_api_token: ["project_source_secret", "sealed", "source_id"],
      slack_bot_token: ["project_source_secret", "sealed", "source_id"],
      github_issues_token: ["project_source_secret", "sealed", "source_id"],
    }[ref.kind];
    return this.scoped(tenantId, async (client) => {
      const [table, column, idColumn] = target;
      // compare-and-set on the value that was read: a concurrent rewrite or a deleted row replaces nothing
      const { rows } = await client.query(
        `UPDATE ${table} SET ${column} = $3::jsonb WHERE tenant_id = $1 AND ${idColumn} = $2 AND ${column} = $4::jsonb RETURNING 1`,
        [tenantId, ref.recordId, JSON.stringify(next), JSON.stringify(previous)],
      );
      return rows.length === 1;
    });
  }
}

/** `RewrapSecrets`'s view of the store (kept apart so `list` keeps one meaning on each port). */
export class PgSealedSecretStore implements SealedSecretStore {
  constructor(private readonly store: PgGithubConnectionStore) {}
  list(tenantId: string): Promise<readonly SealedSecretRef[]> {
    return this.store.listSealed(tenantId);
  }
  replace(tenantId: string, ref: { kind: SecretKind; recordId: string }, previous: SealedSecret, next: SealedSecret): Promise<boolean> {
    return this.store.replace(tenantId, ref, previous, next);
  }
}
