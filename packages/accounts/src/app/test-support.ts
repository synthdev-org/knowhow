// Shared test fakes for the app/ use-case suite (rule-testing rule 4 —
// "fakes/mocks only at ports"). Mirrors
// packages/connectors/runtime/src/app/test-support.ts: NOT a *.test.ts file
// itself (no `describe`/`it` here) so vitest's test glob never picks it up
// as its own suite, and NOT part of the module's public barrel (index.ts) —
// it exists purely to keep every use-case test file's fake construction
// identical and DRY.
//
// Every factory returns the port intersected with its recorded-call arrays
// (the fakeDocumentIngest pattern) — so a test can EITHER assert on what
// flowed through a port (`repo.insertCalls`, `sender.sent`, ...) OR assert
// on the use case's own return value, per rule-testing rule 2.

import type { ConflictAdmin, ConflictDisposition, ConflictStatus, ConflictSummary } from "@knowhow/indexing";
import type { ProvisionWikiIngressInput, ProvisionedWikiIngress, WikiIngressIssuer } from "@knowhow/identity";
import type { ProvisionedTenant, ProvisionTenantInput, ProvisionTenantResult, TenantProvisioner } from "@knowhow/tenancy";
import type { AccessLevel, StructureStore, TenantConfigRecord, TenantConfigStatus } from "@knowhow/wiki";
import { vi } from "vitest";

import type { Clock } from "../domain/clock.js";
import type { EmailSender } from "../domain/email-sender.js";
import { LastAdminError } from "../domain/errors.js";
import type { Invitation, NewInvitation } from "../domain/invitation.js";
import type { InvitationRepository } from "../domain/invitation-repository.js";
import type { InviteLink, InviteLinkJoin, NewInviteLink, ResolvedInviteLink } from "../domain/invite-link.js";
import type { InviteLinkRepository } from "../domain/invite-link-repository.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { PasswordHasher } from "../domain/password-hasher.js";
import type { NewPasswordReset, PasswordReset } from "../domain/password-reset.js";
import type { PasswordResetRepository } from "../domain/password-reset-repository.js";
import type { Role } from "../domain/role.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { NewSession, Session, SessionWithUser } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import type { NewUser, User } from "../domain/user.js";
import type { UserRepository } from "../domain/user-repository.js";

/** The one fixed "now" every use-case test runs at. */
export const NOW = new Date("2026-07-27T00:00:00.000Z");

export const TENANT_ID = "11111111-1111-1111-1111-111111111111";

export function fixedClock(at: Date = NOW): Clock {
  return { now: () => at };
}

/** A `SecureTokenGenerator` that always mints `token` (rule-testing rule 6,
 *  applied to randomness — the accounts/ sibling of connectors/runtime's
 *  `fixedRandomSource`). */
export function fixedTokenGenerator(token: string): SecureTokenGenerator {
  return { next: () => token };
}

export type FakePasswordHasher = PasswordHasher & {
  /** The HASH argument of every `verify` call — the timing-oracle tests
   *  assert the dummy verify never ran against a real stored hash. */
  verifyCalls: string[];
};

export function fakePasswordHasher(options?: {
  /** What every `verify` call resolves to (default `true`). */
  verifyResult?: boolean;
  /** Externally owned recording array, when a test builds the hasher
   *  indirectly (login's `buildLogin`) but still wants the calls. */
  verifyCalls?: string[];
}): FakePasswordHasher {
  const verifyCalls = options?.verifyCalls ?? [];
  return {
    verifyCalls,
    hash: vi.fn(async (plaintext: string) => `hashed:${plaintext}`),
    verify: vi.fn(async (_plaintext: string, hash: string) => {
      verifyCalls.push(hash);
      return options?.verifyResult ?? true;
    }),
  };
}

/** An active `User` on `TENANT_ID` — the roster-shaped rows the ChangeRole/
 *  RemoveMember "last admin" tests build their tenant out of. */
export function makeUser(id: string, role: Role, overrides: Partial<User> = {}): User {
  return {
    id,
    tenantId: TENANT_ID,
    email: `${id}@acme.test`,
    passwordHash: "x",
    role,
    status: "active",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    ...overrides,
  };
}

export type FakeUserRepository = UserRepository & {
  insertCalls: NewUser[];
  roleUpdates: Array<{ tenantId: string; id: string; role: Role }>;
  statusUpdates: Array<{ tenantId: string; id: string; status: string }>;
  passwordUpdates: Array<{ tenantId: string; id: string; passwordHash: string }>;
};

export function fakeUserRepository(options?: {
  /** The tenant's roster: backs `findActiveByTenantId` (returned as-is),
   *  `findById` (lookup by id), and the contract-mandated "last admin"
   *  guard inside `updateRole`/`updateStatus` (computed — active admins
   *  excluding the target). Default `[]`. */
  activeUsers?: User[];
  /** `findByEmail` result (default `null`). Unless overridden below,
   *  `emailInUse` derives from it (`byEmail !== null`). */
  byEmail?: User | null;
  emailInUse?: boolean;
  /** `anyUserExists` answer (default `false`: an unclaimed install). */
  anyUserExists?: boolean;
  /** `insertFirstAdmin` answer when it is not `"echo"`-ed from the DTO: `null` = lost the claim race. */
  insertFirstAdminResult?: User | null | "echo";
  /** `insert` behavior: a fixed `User` to return, `"echo"` to construct the
   *  created row from the inserted DTO (id `"user-1"`, active, stamped at
   *  `NOW`), or a function (e.g. one that throws EmailAlreadyInUseError).
   *  Default: throws — most use cases must never insert. */
  insertResult?: User | "echo" | ((input: NewUser) => Promise<User> | User);
  /** Every method rejects — proves a use case never consults the repository
   *  at all (resolve-session's single-round-trip proof). */
  rejectAll?: boolean;
}): FakeUserRepository {
  const insertCalls: NewUser[] = [];
  const roleUpdates: Array<{ tenantId: string; id: string; role: Role }> = [];
  const statusUpdates: Array<{ tenantId: string; id: string; status: string }> = [];
  const passwordUpdates: Array<{ tenantId: string; id: string; passwordHash: string }> = [];

  if (options?.rejectAll) {
    const fail = async (): Promise<never> => {
      throw new Error("fakeUserRepository: rejectAll — this repository must not be consulted");
    };
    return {
      insertCalls,
      roleUpdates,
      statusUpdates,
      passwordUpdates,
      insert: fail,
      findByEmail: fail,
      emailInUse: fail,
      anyUserExists: fail,
      insertFirstAdmin: fail,
      findById: fail,
      findActiveByTenantId: fail,
      updateRole: fail,
      updateStatus: fail,
      updatePasswordHash: fail,
    };
  }

  const active = options?.activeUsers ?? [];
  const byEmail = options?.byEmail ?? null;

  /** The port contract's "last admin" guard (domain/user-repository.ts —
   *  atomic in real adapters, computed over the roster here): throws when
   *  the target is currently the roster's only active admin. */
  const assertNotLastActiveAdmin = (tenantID: string, id: string): void => {
    const target = active.find((u) => u.id === id);
    const targetIsActiveAdmin = target?.role === "admin" && target.status === "active";
    const otherActiveAdmins = active.filter(
      (u) => u.role === "admin" && u.status === "active" && u.id !== id,
    ).length;
    if (targetIsActiveAdmin && otherActiveAdmins === 0) {
      throw new LastAdminError(tenantID);
    }
  };

  return {
    insertCalls,
    roleUpdates,
    statusUpdates,
    passwordUpdates,
    insert: vi.fn(async (input: NewUser): Promise<User> => {
      insertCalls.push(input);
      const behavior = options?.insertResult;
      if (behavior === undefined) {
        throw new Error("fakeUserRepository: insert not configured for this test");
      }
      if (behavior === "echo") {
        return {
          id: "user-1",
          tenantId: input.tenantId,
          email: input.email,
          passwordHash: input.passwordHash,
          role: input.role,
          status: "active",
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
        };
      }
      if (typeof behavior === "function") {
        return behavior(input);
      }
      return behavior;
    }),
    findByEmail: vi.fn(async () => byEmail),
    emailInUse: vi.fn(async () => options?.emailInUse ?? byEmail !== null),
    anyUserExists: vi.fn(async () => options?.anyUserExists ?? false),
    insertFirstAdmin: vi.fn(async (input: NewUser): Promise<User | null> => {
      insertCalls.push(input);
      const behavior = options !== undefined && "insertFirstAdminResult" in options ? options.insertFirstAdminResult : options?.insertResult;
      if (behavior === null) {
        return null;
      }
      if (behavior === undefined) {
        throw new Error("fakeUserRepository: insertFirstAdmin not configured for this test");
      }
      if (behavior === "echo") {
        return {
          id: "user-1",
          tenantId: input.tenantId,
          email: input.email,
          passwordHash: input.passwordHash,
          role: input.role,
          status: "active",
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
        };
      }
      if (typeof behavior === "function") {
        return behavior(input);
      }
      return behavior;
    }),
    findById: vi.fn(async (_tenantID: string, id: string) => active.find((u) => u.id === id) ?? null),
    findActiveByTenantId: vi.fn(async () => active),
    updateRole: vi.fn(async (tenantID: string, id: string, role: Role) => {
      if (role === "member") {
        assertNotLastActiveAdmin(tenantID, id);
      }
      roleUpdates.push({ tenantId: tenantID, id, role });
    }),
    updateStatus: vi.fn(async (tenantID: string, id: string, status: "active" | "suspended") => {
      if (status === "suspended") {
        assertNotLastActiveAdmin(tenantID, id);
      }
      statusUpdates.push({ tenantId: tenantID, id, status });
    }),
    updatePasswordHash: vi.fn(async (tenantID: string, id: string, passwordHash: string) => {
      passwordUpdates.push({ tenantId: tenantID, id, passwordHash });
    }),
  };
}

export type FakeSessionStore = SessionStore & {
  insertCalls: NewSession[];
  revokeCalls: Array<{ tenantId: string; sessionId: string }>;
  revokedForUsers: string[];
};

export function fakeSessionStore(options?: {
  /** What `findByTokenHashWithUser` resolves (default `null`);
   *  `findByTokenHash` returns its `.session`. */
  resolved?: SessionWithUser | null;
}): FakeSessionStore {
  const insertCalls: NewSession[] = [];
  const revokeCalls: Array<{ tenantId: string; sessionId: string }> = [];
  const revokedForUsers: string[] = [];
  const resolved = options?.resolved ?? null;

  return {
    insertCalls,
    revokeCalls,
    revokedForUsers,
    insert: vi.fn(async (input: NewSession): Promise<Session> => {
      insertCalls.push(input);
      return {
        id: "session-1",
        userId: input.userId,
        tenantId: input.tenantId,
        tokenHash: input.tokenHash.toString("hex"),
        createdAt: NOW.toISOString(),
        expiresAt: input.expiresAt,
        revokedAt: null,
      };
    }),
    findByTokenHash: vi.fn(async () => resolved?.session ?? null),
    findByTokenHashWithUser: vi.fn(async () => resolved),
    // Idempotent — an already-revoked/unknown session is a silent no-op
    // (architecture rule 12), so this only records.
    revoke: vi.fn(async (tenantID: string, id: string) => {
      revokeCalls.push({ tenantId: tenantID, sessionId: id });
    }),
    revokeAllForUser: vi.fn(async (_tenantID: string, userId: string) => {
      revokedForUsers.push(userId);
    }),
  };
}

export type FakeInvitationRepository = InvitationRepository & {
  insertCalls: NewInvitation[];
  statusUpdates: Array<{ tenantId: string; id: string; status: string }>;
};

export function fakeInvitationRepository(options?: {
  /** `findByTokenHash` result (default `null`) — the acceptance path. */
  byTokenHash?: Invitation | null;
  /** `findById` result (default `null`) — the management/revocation path. */
  byId?: Invitation | null;
  /** `accept` behaviour (default: no claim, `null`). */
  accept?: () => User | null;
}): FakeInvitationRepository {
  const insertCalls: NewInvitation[] = [];
  const statusUpdates: Array<{ tenantId: string; id: string; status: string }> = [];

  return {
    insertCalls,
    statusUpdates,
    insert: vi.fn(async (input: NewInvitation): Promise<Invitation> => {
      insertCalls.push(input);
      return {
        id: "invitation-1",
        tenantId: input.tenantId,
        email: input.email,
        role: input.role,
        invitedByUserId: input.invitedByUserId,
        tokenHash: input.tokenHash.toString("hex"),
        status: "pending",
        expiresAt: input.expiresAt,
        createdAt: NOW.toISOString(),
      };
    }),
    findByTokenHash: vi.fn(async () => options?.byTokenHash ?? null),
    findById: vi.fn(async () => options?.byId ?? null),
    accept: vi.fn(async () => options?.accept?.() ?? null),
    updateStatus: vi.fn(async (tenantID: string, id: string, status: Invitation["status"]) => {
      statusUpdates.push({ tenantId: tenantID, id, status });
    }),
  };
}

export type FakeInviteLinkRepository = InviteLinkRepository & {
  upserts: NewInviteLink[];
  joins: InviteLinkJoin[];
  deletedTenants: string[];
};

export function fakeInviteLinkRepository(options?: {
  /** `findByTokenHash` result (default `null`). */
  resolved?: ResolvedInviteLink | null;
  /** `findByTenantId` result (default `null`). */
  current?: InviteLink | null;
  /** `join` result (default `null`: the link was revoked first). */
  joined?: User | null;
}): FakeInviteLinkRepository {
  const upserts: NewInviteLink[] = [];
  const joins: InviteLinkJoin[] = [];
  const deletedTenants: string[] = [];
  return {
    upserts,
    joins,
    deletedTenants,
    upsert: vi.fn(async (input: NewInviteLink): Promise<InviteLink> => {
      upserts.push(input);
      return {
        tenantId: input.tenantId,
        allowedEmailDomain: input.allowedEmailDomain,
        createdByUserId: input.createdByUserId,
        expiresAt: input.expiresAt,
        createdAt: NOW.toISOString(),
      };
    }),
    findByTenantId: vi.fn(async () => options?.current ?? null),
    delete: vi.fn(async (tenantId: string) => {
      deletedTenants.push(tenantId);
    }),
    findByTokenHash: vi.fn(async () => options?.resolved ?? null),
    join: vi.fn(async (input: InviteLinkJoin) => {
      joins.push(input);
      return options?.joined ?? null;
    }),
  };
}

/** An SSO config for `TENANT_ID`; override per test. */
export function makeOidcConfig(overrides: Partial<OidcConfig> = {}): OidcConfig {
  return {
    id: "oidc-1",
    tenantId: TENANT_ID,
    issuer: "https://idp.acme.test",
    clientId: "client",
    allowedEmailDomain: "acme.test",
    ssoEnforced: false,
    status: "active",
    hasBeenUsedSuccessfully: false,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    ...overrides,
  };
}

/** The slice of `OidcConfigRepository` the invite-link use cases read. */
export function fakeOidcLookup(options?: {
  /** This tenant's own config (default none). */
  own?: OidcConfig | null;
  /** The config that holds a domain claim (default none). */
  byDomain?: OidcConfig | null;
}): Pick<OidcConfigRepository, "findByTenantId" | "findByAllowedDomain"> {
  return {
    findByTenantId: vi.fn(async () => options?.own ?? null),
    findByAllowedDomain: vi.fn(async () => options?.byDomain ?? null),
  };
}

export type FakePasswordResetRepository = PasswordResetRepository & {
  insertCalls: NewPasswordReset[];
  markUsedCalls: Array<{ tenantId: string; id: string }>;
};

export function fakePasswordResetRepository(options?: {
  /** `findByTokenHash` result (default `null`). */
  byTokenHash?: PasswordReset | null;
}): FakePasswordResetRepository {
  const insertCalls: NewPasswordReset[] = [];
  const markUsedCalls: Array<{ tenantId: string; id: string }> = [];

  return {
    insertCalls,
    markUsedCalls,
    insert: vi.fn(async (input: NewPasswordReset): Promise<PasswordReset> => {
      insertCalls.push(input);
      return {
        id: "reset-1",
        tenantId: input.tenantId,
        userId: input.userId,
        tokenHash: input.tokenHash.toString("hex"),
        status: "pending",
        expiresAt: input.expiresAt,
        createdAt: NOW.toISOString(),
      };
    }),
    findByTokenHash: vi.fn(async () => options?.byTokenHash ?? null),
    markUsed: vi.fn(async (tenantID: string, id: string) => {
      markUsedCalls.push({ tenantId: tenantID, id });
    }),
  };
}

export interface SentEmail {
  to: string;
  template: string;
  data: Record<string, string>;
}

export type FakeEmailSender = EmailSender & { sent: SentEmail[] };

export function fakeEmailSender(): FakeEmailSender {
  const sent: SentEmail[] = [];
  return {
    sent,
    send: vi.fn(async (to, template, data) => {
      sent.push({ to, template, data });
    }),
  };
}

export type FakeTenantProvisioner = TenantProvisioner & { calls: ProvisionTenantInput[]; soleCalls: ProvisionTenantInput[] };

/** `provisionSoleTenant` resolves `sole` (default: `result.tenant`; pass `null` for the "several tenants" refusal). */
export function fakeTenantProvisioner(result: ProvisionTenantResult, sole?: ProvisionedTenant | null): FakeTenantProvisioner {
  const calls: ProvisionTenantInput[] = [];
  const soleCalls: ProvisionTenantInput[] = [];
  return {
    calls,
    soleCalls,
    provisionSoleTenant: vi.fn(async (input: ProvisionTenantInput) => {
      soleCalls.push(input);
      return sole === undefined ? result.tenant : sole;
    }),
    provision: vi.fn(async (input: ProvisionTenantInput) => {
      calls.push(input);
      return result;
    }),
  };
}

/** RegisterAccount's STEP 5 wiki-ingress port (@knowhow/identity). */
export type FakeWikiIngressIssuer = WikiIngressIssuer & {
  provisionCalls: ProvisionWikiIngressInput[];
};

export function fakeWikiIngressIssuer(options?: {
  /** When set, provision() rejects with this (default: resolves normally). */
  provisionRejects?: boolean;
}): FakeWikiIngressIssuer {
  const provisionCalls: ProvisionWikiIngressInput[] = [];
  return {
    provisionCalls,
    provision: vi.fn(async (input: ProvisionWikiIngressInput): Promise<ProvisionedWikiIngress> => {
      provisionCalls.push(input);
      if (options?.provisionRejects) {
        throw new Error("fakeWikiIngressIssuer: provision rejected");
      }
      return { id: "wiki-ingress-1", tenantId: input.tenantId, ingressKey: input.ingressKey };
    }),
  };
}

/** RegisterAccount's STEP 5 wiki-tenant-config port (@knowhow/wiki, narrowed to Pick<StructureStore, "upsertTenantConfig">). */
export type FakeWikiTenantConfigWriter = Pick<StructureStore, "upsertTenantConfig" | "getTenantConfig"> & {
  upsertTenantConfigCalls: Array<{ tenantId: string; accessLevel: AccessLevel; status: TenantConfigStatus }>;
};

export function fakeWikiTenantConfigWriter(options?: {
  /** When set, upsertTenantConfig() rejects with this (default: resolves normally). */
  upsertTenantConfigRejects?: boolean;
  /** What getTenantConfig() resolves (default `null`: the wiki is not onboarded yet). */
  existingConfig?: TenantConfigRecord | null;
  /** When set, getTenantConfig() rejects. */
  getTenantConfigRejects?: boolean;
}): FakeWikiTenantConfigWriter {
  const upsertTenantConfigCalls: Array<{ tenantId: string; accessLevel: AccessLevel; status: TenantConfigStatus }> = [];
  return {
    upsertTenantConfigCalls,
    getTenantConfig: vi.fn(async (): Promise<TenantConfigRecord | null> => {
      if (options?.getTenantConfigRejects) {
        throw new Error("fakeWikiTenantConfigWriter: getTenantConfig rejected");
      }
      return options?.existingConfig ?? null;
    }),
    upsertTenantConfig: vi.fn(async (tenantId: string, accessLevel: AccessLevel, status: TenantConfigStatus): Promise<TenantConfigRecord> => {
      upsertTenantConfigCalls.push({ tenantId, accessLevel, status });
      if (options?.upsertTenantConfigRejects) {
        throw new Error("fakeWikiTenantConfigWriter: upsertTenantConfig rejected");
      }
      return { tenantId, accessLevel, status, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() };
    }),
  };
}

/** ListConflicts/DismissConflict/RevertResolution's port
 * (@knowhow/indexing). `listConflictsResult` is what `listConflicts`
 * resolves; `dismissConflictError`/`revertResolutionError`, when set, make
 * the corresponding method reject with that error instead of resolving
 * (the "already resolved" 409-shaped rejection path,
 * spec-reconciliation.md decision 7). */
export type FakeConflictAdmin = ConflictAdmin & {
  listConflictsCalls: Array<{ tenantId: string; disposition?: ConflictDisposition; status?: ConflictStatus; limit: number; cursor?: string }>;
  dismissConflictCalls: Array<{ tenantId: string; conflictId: string; note: string }>;
  revertResolutionCalls: Array<{ tenantId: string; conflictId: string; note: string }>;
};

export function fakeConflictAdmin(options?: {
  listConflictsResult?: { items: ConflictSummary[]; nextCursor?: string };
  dismissConflictError?: Error;
  revertResolutionError?: Error;
}): FakeConflictAdmin {
  const listConflictsCalls: FakeConflictAdmin["listConflictsCalls"] = [];
  const dismissConflictCalls: FakeConflictAdmin["dismissConflictCalls"] = [];
  const revertResolutionCalls: FakeConflictAdmin["revertResolutionCalls"] = [];
  const listConflictsResult = options?.listConflictsResult ?? { items: [] };

  return {
    listConflictsCalls,
    dismissConflictCalls,
    revertResolutionCalls,
    listConflicts: vi.fn(async (req) => {
      listConflictsCalls.push(req);
      return listConflictsResult;
    }),
    dismissConflict: vi.fn(async (req) => {
      dismissConflictCalls.push(req);
      if (options?.dismissConflictError) {
        throw options.dismissConflictError;
      }
    }),
    revertResolution: vi.fn(async (req) => {
      revertResolutionCalls.push(req);
      if (options?.revertResolutionError) {
        throw options.revertResolutionError;
      }
    }),
  };
}
