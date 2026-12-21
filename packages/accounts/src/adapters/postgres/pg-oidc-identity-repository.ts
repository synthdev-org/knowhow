// Postgres-backed `OidcIdentityRepository` implementation (architecture rule
// 3). `provisionUser` is the ONE method in this file that also writes
// `accounts.user` (and `accounts.invitation`) — see the domain port's own header comment for why that's
// still "one data owner" in architecture rule 11's actual sense (both tables
// are accounts/-owned; this is intra-module atomicity, not a cross-module
// transaction rule 9 forbids). Duplicates `PgUserRepository`'s own
// `INSERT_USER_SQL`/row-mapping rather than importing its private constants
// — a deliberate small amount of duplication for the one operation that
// genuinely needs both tables inside a single transaction.

import { EmailAlreadyInUseError } from "../../domain/errors.js";
import type { OidcIdentity } from "../../domain/oidc-identity.js";
import type { JitProvisionResult, OidcIdentityRepository } from "../../domain/oidc-identity-repository.js";
import type { NewUser, User } from "../../domain/user.js";
import type { Role } from "../../domain/role.js";
import type { PgClient } from "./pg-client.js";
import { claimInvitation } from "./pg-invitation-repository.js";
import type { PgPool } from "./pg-pool.js";
import { isUniqueViolationError, withManagementConnection } from "./tenant-scoped.js";

interface OidcIdentityRow {
  id: string;
  tenant_id: string;
  user_id: string;
  issuer: string;
  subject: string;
  created_at: string | Date;
}

interface UserRow {
  id: string;
  tenant_id: string;
  email: string;
  password_hash: string | null;
  role: Role;
  status: "active" | "suspended";
  created_at: string | Date;
  updated_at: string | Date;
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapIdentityRow(row: OidcIdentityRow): OidcIdentity {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    issuer: row.issuer,
    subject: row.subject,
    createdAt: toIso(row.created_at),
  };
}

function mapUserRow(row: UserRow): User {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    email: row.email,
    passwordHash: row.password_hash,
    role: row.role,
    status: row.status,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

const RESOLVE_BY_SUBJECT_SQL = "SELECT * FROM accounts.resolve_oidc_identity_by_subject($1, $2, $3)";

const INSERT_USER_SQL = `
  INSERT INTO accounts.user (tenant_id, email, password_hash, role)
  VALUES ($1, $2, $3, $4)
  RETURNING *
`;

const INSERT_IDENTITY_SQL = `
  INSERT INTO accounts.oidc_identity (tenant_id, user_id, issuer, subject)
  VALUES ($1, $2, $3, $4)
  RETURNING *
`;

// Q11 (plan-first-run.md): an account made through the invite link has an
// unverified email, so the first SSO link hands it over to the verified owner.
const LOCK_JOINED_BY_LINK_SQL = "SELECT joined_by_link FROM accounts.user WHERE tenant_id = $1 AND id = $2 FOR UPDATE";
const CLEAR_LINK_JOINER_SQL =
  "UPDATE accounts.user SET password_hash = NULL, joined_by_link = false, updated_at = now() WHERE tenant_id = $1 AND id = $2";
const REVOKE_SESSIONS_SQL =
  "UPDATE accounts.session SET revoked_at = now() WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL";

export class PgOidcIdentityRepository implements OidcIdentityRepository {
  constructor(
    /** Only used by `findBySubject` (bootstrapping resolution, scoped to a
     *  known `tenantId` but still no authenticated management session — see
     *  the domain port's own doc comment). */
    private readonly resolutionClient: PgClient,
    private readonly pool: PgPool,
  ) {}

  async findBySubject(tenantId: string, issuer: string, subject: string): Promise<OidcIdentity | null> {
    const { rows } = await this.resolutionClient.query<OidcIdentityRow>(RESOLVE_BY_SUBJECT_SQL, [tenantId, issuer, subject]);
    const row = rows[0];
    return row ? mapIdentityRow(row) : null;
  }

  async linkUser(tenantId: string, userId: string, issuer: string, subject: string): Promise<OidcIdentity | null> {
    try {
      let handedOver = false;
      const identity = await withManagementConnection(this.pool, tenantId, async (client) => {
        const { rows } = await client.query<OidcIdentityRow>(INSERT_IDENTITY_SQL, [tenantId, userId, issuer, subject]);
        if (!rows[0]) {
          throw new Error("accounts.oidc_identity insert (linking) returned no row");
        }
        const joiner = await client.query<{ joined_by_link: boolean }>(LOCK_JOINED_BY_LINK_SQL, [tenantId, userId]);
        if (joiner.rows[0]?.joined_by_link === true) {
          await client.query(CLEAR_LINK_JOINER_SQL, [tenantId, userId]);
          await client.query(REVOKE_SESSIONS_SQL, [tenantId, userId]);
          handedOver = true;
        }
        return mapIdentityRow(rows[0]);
      });
      if (handedOver) {
        // Security audit trail: a link-joined account lost its password.
        // eslint-disable-next-line no-console
        console.info("accounts: sso linked an invite-link account, password and sessions cleared", { userId, tenantId });
      }
      // Security audit trail: this identity can now sign in as an existing user.
      // eslint-disable-next-line no-console
      console.info("accounts: sso identity linked", { userId, tenantId, issuer });
      return identity;
    } catch (error) {
      if (isUniqueViolationError(error)) {
        return null;
      }
      throw error;
    }
  }

  async provisionUser(newUser: NewUser, issuer: string, subject: string): Promise<JitProvisionResult> {
    try {
      let invitationId: string | undefined;
      const result = await withManagementConnection(this.pool, newUser.tenantId, async (client) => {
        const invitation = await claimInvitation(client, newUser.tenantId, newUser.email);
        invitationId = invitation?.id;

        const { rows: userRows } = await client.query<UserRow>(INSERT_USER_SQL, [
          newUser.tenantId,
          newUser.email,
          newUser.passwordHash,
          invitation?.role ?? newUser.role,
        ]);
        const userRow = userRows[0];
        if (!userRow) {
          throw new Error("accounts.user insert (JIT provisioning) returned no row");
        }

        const { rows: identityRows } = await client.query<OidcIdentityRow>(INSERT_IDENTITY_SQL, [
          newUser.tenantId,
          userRow.id,
          issuer,
          subject,
        ]);
        const identityRow = identityRows[0];
        if (!identityRow) {
          throw new Error("accounts.oidc_identity insert (JIT provisioning) returned no row");
        }

        return { user: mapUserRow(userRow), identity: mapIdentityRow(identityRow) };
      });
      if (invitationId) {
        // Security audit trail: the invitation decided this user's role.
        // eslint-disable-next-line no-console
        console.info("accounts: sso sign-in accepted an invitation", {
          userId: result.user.id,
          tenantId: newUser.tenantId,
          invitationId,
          role: result.user.role,
        });
      }
      return result;
    } catch (error) {
      // Both a duplicate email (accounts.user.email) and a duplicate
      // (tenant_id, issuer, subject) (a race between two concurrent callbacks
      // for the same never-before-seen subject) surface here as a unique
      // violation; the caller has already checked `findBySubject` returned
      // null moments earlier, so a duplicate-email collision is the far more
      // likely real-world cause — mapped to the same typed error every other
      // accounts.user insert path already uses.
      if (isUniqueViolationError(error)) {
        throw new EmailAlreadyInUseError(newUser.email);
      }
      throw error;
    }
  }
}
