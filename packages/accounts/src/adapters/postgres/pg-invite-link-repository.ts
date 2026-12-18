// Postgres-backed `InviteLinkRepository` (architecture rule 3). One class
// implements the whole port, like `PgInvitationRepository`: `findByTokenHash`
// is the bootstrapping resolution, the rest is management path.
//
// Lock order everywhere (so concurrent writers cannot deadlock): the creator's
// user row first, then the link row. `PgUserRepository.writeAdminStanding`
// takes them in the same order.

import { isPublicMailDomain } from "../../domain/email-domain.js";
import { EmailAlreadyInUseError, ForbiddenError } from "../../domain/errors.js";
import type { InviteLink, InviteLinkJoin, NewInviteLink, ResolvedInviteLink } from "../../domain/invite-link.js";
import type { InviteLinkRepository } from "../../domain/invite-link-repository.js";
import type { User } from "../../domain/user.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool } from "./pg-pool.js";
import { mapUserRow, type UserRow } from "./pg-user-repository.js";
import { isUniqueViolationError, withManagementConnection } from "./tenant-scoped.js";

interface InviteLinkRow {
  tenant_id: string;
  allowed_email_domain: string | null;
  created_by_user_id: string;
  expires_at: string | Date;
  created_at: string | Date;
}

interface ResolvedRow extends InviteLinkRow {
  creator_active_admin: boolean;
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapRow(row: InviteLinkRow): InviteLink {
  return {
    tenantId: row.tenant_id,
    allowedEmailDomain: row.allowed_email_domain,
    createdByUserId: row.created_by_user_id,
    expiresAt: toIso(row.expires_at),
    createdAt: toIso(row.created_at),
  };
}

const RESOLVE_SQL = "SELECT * FROM accounts.resolve_invite_link_by_token($1)";

const FIND_BY_TENANT_SQL =
  "SELECT tenant_id, allowed_email_domain, created_by_user_id, expires_at, created_at FROM accounts.invite_link WHERE tenant_id = $1";

const DELETE_SQL = "DELETE FROM accounts.invite_link WHERE tenant_id = $1";

const LOCK_ACTIVE_ADMIN_SQL =
  "SELECT id FROM accounts.user WHERE tenant_id = $1 AND id = $2 AND role = 'admin' AND status = 'active' FOR SHARE";

// `clock_timestamp()`, not `now()`, so a replace inside a long transaction still
// stamps its own time.
const UPSERT_SQL = `
  INSERT INTO accounts.invite_link (tenant_id, token_hash, allowed_email_domain, created_by_user_id, expires_at, created_at)
  VALUES ($1, $2, $3, $4, $5, clock_timestamp())
  ON CONFLICT (tenant_id) DO UPDATE SET
    token_hash = EXCLUDED.token_hash,
    allowed_email_domain = EXCLUDED.allowed_email_domain,
    created_by_user_id = EXCLUDED.created_by_user_id,
    expires_at = EXCLUDED.expires_at,
    created_at = EXCLUDED.created_at
  RETURNING tenant_id, allowed_email_domain, created_by_user_id, expires_at, created_at
`;

const FIND_CREATOR_SQL = "SELECT created_by_user_id FROM accounts.invite_link WHERE tenant_id = $1";

// FOR SHARE: a concurrent replace or revoke waits for this transaction, or this
// one waits for it and then sees the new row. Replace reuses the row, hence the
// token-hash and creator comparison.
const LOCK_LINK_SQL = `
  SELECT 1 FROM accounts.invite_link
  WHERE tenant_id = $1 AND token_hash = $2 AND created_by_user_id = $3 AND expires_at > now()
  FOR SHARE
`;

// FOR SHARE makes a concurrent SSO save wait for this join to commit, so the check below cannot go stale.
const LOCK_OIDC_CONFIG_SQL = `
  SELECT status, allowed_email_domain FROM accounts.oidc_config WHERE tenant_id = $1 FOR SHARE
`;

// The role is a literal: no input can carry one.
const INSERT_MEMBER_SQL = `
  INSERT INTO accounts.user (tenant_id, email, password_hash, role, joined_by_link)
  VALUES ($1, $2, $3, 'member', true)
  RETURNING *
`;

export class PgInviteLinkRepository implements InviteLinkRepository {
  constructor(
    private readonly resolutionClient: PgClient,
    private readonly pool: PgPool,
  ) {}

  async upsert(input: NewInviteLink): Promise<InviteLink> {
    return withManagementConnection(this.pool, input.tenantId, async (client) => {
      const creator = await client.query(LOCK_ACTIVE_ADMIN_SQL, [input.tenantId, input.createdByUserId]);
      if (!creator.rows[0]) {
        throw new ForbiddenError("invite", "Member");
      }
      const { rows } = await client.query<InviteLinkRow>(UPSERT_SQL, [
        input.tenantId,
        input.tokenHash,
        input.allowedEmailDomain,
        input.createdByUserId,
        input.expiresAt,
      ]);
      if (!rows[0]) {
        throw new Error("accounts.invite_link upsert returned no row");
      }
      return mapRow(rows[0]);
    });
  }

  async findByTenantId(tenantId: string): Promise<InviteLink | null> {
    return withManagementConnection(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<InviteLinkRow>(FIND_BY_TENANT_SQL, [tenantId]);
      return rows[0] ? mapRow(rows[0]) : null;
    });
  }

  async delete(tenantId: string): Promise<void> {
    await withManagementConnection(this.pool, tenantId, async (client) => {
      await client.query(DELETE_SQL, [tenantId]);
    });
  }

  async findByTokenHash(tokenHash: Buffer): Promise<ResolvedInviteLink | null> {
    const { rows } = await this.resolutionClient.query<ResolvedRow>(RESOLVE_SQL, [tokenHash]);
    const row = rows[0];
    return row ? { ...mapRow(row), creatorActiveAdmin: row.creator_active_admin === true } : null;
  }

  async join(input: InviteLinkJoin): Promise<User | null> {
    try {
      return await withManagementConnection(this.pool, input.tenantId, async (client) => {
        const current = await client.query<{ created_by_user_id: string }>(FIND_CREATOR_SQL, [input.tenantId]);
        const creatorId = current.rows[0]?.created_by_user_id;
        if (creatorId === undefined) {
          return null;
        }
        if (!(await client.query(LOCK_ACTIVE_ADMIN_SQL, [input.tenantId, creatorId])).rows[0]) {
          return null;
        }
        if (!(await client.query(LOCK_LINK_SQL, [input.tenantId, input.tokenHash, creatorId])).rows[0]) {
          return null;
        }
        // Same predicate as the app layer's isSsoConfigured: SSO switched on since the preview refuses the join.
        const sso = (await client.query<{ status: string; allowed_email_domain: string }>(LOCK_OIDC_CONFIG_SQL, [input.tenantId])).rows[0];
        if (sso && sso.status === "active" && !isPublicMailDomain(sso.allowed_email_domain)) {
          return null;
        }
        const { rows } = await client.query<UserRow>(INSERT_MEMBER_SQL, [input.tenantId, input.email, input.passwordHash]);
        if (!rows[0]) {
          throw new Error("accounts.user insert (invite link join) returned no row");
        }
        return mapUserRow(rows[0]);
      });
    } catch (error) {
      if (isUniqueViolationError(error)) {
        throw new EmailAlreadyInUseError(input.email);
      }
      throw error;
    }
  }
}
