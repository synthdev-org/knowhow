// accounts/app's first-run claim use case (spec-accounts.md "Amendment
// (2026-12-17): first-run flow of a self-hosted install", docs/plans/
// plan-first-run.md Phase 1). `POST /register` is a ONE-TIME CLAIM, never open
// signup: the first caller on an unclaimed install creates the install's one
// organisation and its admin; every later call is refused.
//
// Spans two modules' data (a tenancy.tenant row and an accounts.user row) with
// no shared transaction (architecture rule 9). The atomicity lives inside each
// owner instead:
//   - tenancy/'s `provisionSoleTenant` creates-or-adopts THE tenant under its
//     own lock (concurrent claimants with different keys get the same tenant,
//     no orphan);
//   - accounts/'s `insertFirstAdmin` re-checks "no user yet" under its own
//     lock in the same transaction as the insert (one admin, ever).
// "Claimed" means any accounts.user row exists. Users are suspended, never
// deleted, so a claim cannot revert. Do NOT reintroduce a "tenant has no
// users, so allow it" shortcut anywhere else: this pair of locks is the guard.
//
// A user-less tenant that already exists (provisioned by ops, or left by a
// crashed claim) is ADOPTED, indexed data included (plan Q3). Several tenants,
// or a sole tenant that is not `active`, refuse the claim (InstallUnavailable).

import type { TenantProvisioner } from "@knowhow/tenancy";
import type { WikiIngressIssuer } from "@knowhow/identity";
import type { StructureStore } from "@knowhow/wiki";

import type { Clock } from "../domain/clock.js";
import { InstallClaimedError, InstallUnavailableError, ValidationError } from "../domain/errors.js";
import { assertAcceptablePassword } from "../domain/password-policy.js";
import type { PasswordHasher } from "../domain/password-hasher.js";
import type { UserRepository } from "../domain/user-repository.js";

export interface RegisterAccountDeps {
  tenantProvisioner: TenantProvisioner;
  userRepository: UserRepository;
  passwordHasher: PasswordHasher;
  clock: Clock;
  wikiIngressIssuer: WikiIngressIssuer;
  wikiTenantConfigWriter: Pick<StructureStore, "upsertTenantConfig" | "getTenantConfig">;
  onWikiProvisioningFailure?: (tenantId: string, step: "ingress" | "tenant-config", cause: unknown) => void;
}

export interface RegisterAccountInput {
  companyKey: string;
  companyName: string;
  adminEmail: string;
  adminPassword: string;
}

export interface RegisterAccountResult {
  tenantId: string;
  userId: string;
}

/**
 * Minimal domain validation (throws {@link ValidationError}) — the DB
 * columns are bare TEXT/citext NOT NULL, so without this an all-empty
 * registration would provision a real tenant and admin row. The password
 * floor is the module-wide policy in domain/password-policy.ts — shared with
 * AcceptInvitation and ResetPassword, the other two flows that accept a
 * caller-chosen plaintext password.
 */
function validateInput(input: RegisterAccountInput): void {
  if (input.companyKey.trim() === "") {
    throw new ValidationError("companyKey", "must not be empty");
  }
  if (input.companyName.trim() === "") {
    throw new ValidationError("companyName", "must not be empty");
  }
  if (input.adminEmail.trim() === "" || !input.adminEmail.includes("@")) {
    throw new ValidationError("adminEmail", "must be an email address");
  }
  assertAcceptablePassword("adminPassword", input.adminPassword);
}

export class RegisterAccount {
  constructor(private readonly deps: RegisterAccountDeps) {}

  async execute(input: RegisterAccountInput): Promise<RegisterAccountResult> {
    validateInput(input);

    // Cheap early refusal; the authoritative check is insertFirstAdmin's.
    // (Any taken email implies a claimed install, so no email pre-check.)
    if (await this.deps.userRepository.anyUserExists()) {
      throw new InstallClaimedError();
    }

    const tenant = await this.deps.tenantProvisioner.provisionSoleTenant({
      key: input.companyKey,
      name: input.companyName,
    });
    if (tenant === null || tenant.status !== "active") {
      const reason = tenant === null ? "several_tenants" : "tenant_not_active";
      // eslint-disable-next-line no-console
      console.warn("accounts: claim refused, an operator must fix tenancy", { reason });
      throw new InstallUnavailableError(reason);
    }

    const passwordHash = await this.deps.passwordHasher.hash(input.adminPassword);

    // Throws EmailAlreadyInUseError on a unique-violation (adapter
    // translation) — propagated untouched. null: another claimant won.
    const user = await this.deps.userRepository.insertFirstAdmin({
      tenantId: tenant.id,
      email: input.adminEmail,
      passwordHash,
      role: "admin",
    });
    if (user === null) {
      throw new InstallClaimedError("race");
    }

    // STEP 5 (docs/plans/plan-fix-wiki-ingress-provision.md; spec-accounts.md
    // Decision #28): provision the new tenant's wiki access. Two independent
    // fire-and-forget calls, each with its own catch, both
    // best-effort (never awaited, never blocks or fails
    // registration, never rolled back) and architecture rule 9 (no ordering
    // dependency between unrelated cross-module writes). Shared failure
    // handling lives in reportWikiProvisioningFailure below so the two calls
    // don't hand-copy the same log/callback shape (code-review finding).
    // An adopted tenant may already be wiki-provisioned: ingress provisioning
    // is NOT repeatable (identity.wiki_ingress.ingress_key is UNIQUE) and
    // upsertTenantConfig would overwrite, so a present tenant config means
    // "already onboarded, touch nothing".
    if (await this.wikiAlreadyOnboarded(tenant.id)) {
      return { tenantId: tenant.id, userId: user.id };
    }
    void this.deps.wikiIngressIssuer
      .provision({ tenantId: tenant.id, ingressKey: tenant.key })
      .catch((cause: unknown) => this.reportWikiProvisioningFailure(tenant.id, "ingress", "provision wiki ingress", cause));
    void this.deps.wikiTenantConfigWriter
      .upsertTenantConfig(tenant.id, "internal", "active")
      .catch((cause: unknown) => this.reportWikiProvisioningFailure(tenant.id, "tenant-config", "onboard wiki tenant config", cause));

    return { tenantId: tenant.id, userId: user.id };
  }

  /** Best-effort read; a failed read counts as "not onboarded" so a transient
   * error cannot leave a fresh install without wiki access (a repeat provision
   * then just fails on the unique key and is reported like any STEP 5 failure). */
  private async wikiAlreadyOnboarded(tenantId: string): Promise<boolean> {
    try {
      return (await this.deps.wikiTenantConfigWriter.getTenantConfig(tenantId)) !== null;
    } catch (cause) {
      this.reportWikiProvisioningFailure(tenantId, "tenant-config", "read wiki tenant config", cause);
      return false;
    }
  }

  /** Shared STEP 5 failure path for both wiki-provisioning calls: logs once,
   * then forwards to the optional caller-supplied counter callback. Kept as
   * one method (rather than duplicated inline per call) so the log
   * format/callback shape can't drift between the two call sites. */
  private reportWikiProvisioningFailure(
    tenantId: string,
    step: "ingress" | "tenant-config",
    action: string,
    cause: unknown,
  ): void {
    // eslint-disable-next-line no-console
    console.error(`accounts: RegisterAccount failed to ${action} - tenant/user already committed, wiki access will be unavailable until manually recovered`, {
      tenantId,
      cause,
    });
    this.deps.onWikiProvisioningFailure?.(tenantId, step, cause);
  }
}
