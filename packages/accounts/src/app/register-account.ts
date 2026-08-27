// accounts/app's public-signup use case (spec-accounts.md "Registration and
// the two-module write", as security-amended — see below). Spans two modules'
// data (a tenancy.tenant row and an accounts.user row) with no shared
// transaction (architecture rule 9).
//
// SECURITY: registration only proceeds when THIS call's `provision` actually
// created the tenant (`created: true` from tenancy/'s TenantProvisioner port).
// A pre-existing tenant — however it came to exist (registered earlier,
// ops-provisioned via tenancy/'s ProvisionTenant, provisioned before accounts/
// existed, or orphaned by a crash mid-registration) — means the company key is
// taken, and the call is rejected with AlreadyRegisteredError. Enforcing on
// the `created` flag (not on a read-then-write "does the tenant have users
// yet?" check) closes two holes at once:
//   1. Dormant-tenant takeover — a tenant with zero active users could
//      previously be claimed as admin by anyone who knew/guessed its
//      companyKey, granting access to its already-indexed KB.
//   2. Concurrent-registration race — two simultaneous registrations with the
//      same companyKey both saw "no users yet" (the window spanned a bcrypt
//      hash) and both inserted, making two strangers co-admins of one tenant.
//      With the flag, Postgres's conflict resolution guarantees exactly one
//      of the racing provisions observes `created: true`.
//
// Known availability wart, accepted deliberately: a crash between step 1
// (tenant created) and step 2 (user insert) leaves a user-less tenant whose
// key can never be registered again through this use case — the retry that
// the previous design self-healed now rejects. Recovery is an ops action
// (delete the orphaned tenancy.tenant row). Do NOT reintroduce a "no active
// users yet, so allow it" bypass to smooth that retry — it is exactly the
// takeover/race hole above.
//
// STEP 4 (spec-licensing.md Decision 5): every successful registration also
// grants the new tenant a 14-day trial via licensing/'s TenantEntitlementWriter.
// This call happens AFTER steps 1-3 are already committed — it is a THIRD
// separate cross-module call, never wrapped in a shared transaction with the
// tenant/user writes (architecture rule 9) — is UNCONDITIONAL (this class
// never branches on LICENSING_MODE; it doesn't know or care which
// LicenseSource is wired at the composition root), and its failure is
// swallowed on purpose: a crash here must yield a longer-than-14-day
// effective trial (nothing gates the tenant until licensing's own
// reconciliation job notices and grants it later), never a shorter one and
// never a broken signup. Do NOT let a grantTrial failure fail
// RegisterAccount.execute or roll back the tenant/user already committed.

import type { TenantProvisioner } from "@knowhow/tenancy";
import type { TenantEntitlementWriter } from "@knowhow/licensing";
import type { WikiIngressIssuer } from "@knowhow/identity";
import type { StructureStore } from "@knowhow/wiki";

import type { Clock } from "../domain/clock.js";
import { AlreadyRegisteredError, EmailAlreadyInUseError, ValidationError } from "../domain/errors.js";
import { assertAcceptablePassword } from "../domain/password-policy.js";
import type { PasswordHasher } from "../domain/password-hasher.js";
import type { UserRepository } from "../domain/user-repository.js";

/** How long a fresh registration's grantTrial(...) window is
 * (spec-licensing.md Decision 5 — "registration also grants a 14-day
 * trial"). */
const TRIAL_DURATION_MS = 14 * 24 * 60 * 60 * 1000;

export interface RegisterAccountDeps {
  tenantProvisioner: TenantProvisioner;
  userRepository: UserRepository;
  passwordHasher: PasswordHasher;
  tenantEntitlementWriter: TenantEntitlementWriter;
  clock: Clock;
  wikiIngressIssuer: WikiIngressIssuer;
  wikiTenantConfigWriter: Pick<StructureStore, "upsertTenantConfig">;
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

    // Duplicate-email pre-check BEFORE provisioning the tenant: without it, a
    // taken adminEmail would create the tenant first, then fail on the user
    // insert — permanently burning the companyKey via the `created: false`
    // guard below (spec-accounts.md accepts that orphan for the CRASH window
    // only, and rejects saga/compensation machinery; this closes the
    // DETERMINISTIC path to it). The check-then-insert race window that
    // remains collapses into exactly that accepted crash wart: the insert
    // below still fails typed (unique violation -> EmailAlreadyInUseError).
    if (await this.deps.userRepository.emailInUse(input.adminEmail)) {
      throw new EmailAlreadyInUseError(input.adminEmail);
    }

    const { tenant, created } = await this.deps.tenantProvisioner.provision({
      key: input.companyKey,
      name: input.companyName,
    });

    // The enforcement (see header): only the call that created the tenant may
    // register its first admin. `created: false` — an established tenant,
    // with or without users — is a conflict, never an adoption.
    if (!created) {
      throw new AlreadyRegisteredError(input.companyKey);
    }

    const passwordHash = await this.deps.passwordHasher.hash(input.adminPassword);

    // insert() throws EmailAlreadyInUseError on a unique-violation (adapter
    // translation) — propagated untouched, never caught here.
    const user = await this.deps.userRepository.insert({
      tenantId: tenant.id,
      email: input.adminEmail,
      passwordHash,
      role: "admin",
    });

    // Step 4 (see header comment): unconditional, best-effort, fire-and-forget
    // — never awaited, since its outcome/timing must never affect the
    // caller-visible registration result or its latency (mirrors main.ts's own
    // `void refreshLicenseState.runPhoneHomeCheck().catch(...)` pattern for
    // the same "best-effort, must never block" contract). The crash-window
    // reconciliation job (a different module's concern) is what detects and
    // heals a failure here in production — this method only logs it.
    const expiresAt = new Date(this.deps.clock.now().getTime() + TRIAL_DURATION_MS);
    void this.deps.tenantEntitlementWriter.grantTrial(tenant.id, expiresAt).catch((cause: unknown) => {
      // eslint-disable-next-line no-console
      console.error("accounts: RegisterAccount failed to grantTrial — tenant/user already committed, trial grant will lag until reconciliation", {
        tenantId: tenant.id,
        cause,
      });
    });

    // STEP 5 (docs/plans/plan-fix-wiki-ingress-provision.md; spec-accounts.md
    // Decision #28): provision the new tenant's wiki access. Two independent
    // fire-and-forget calls, each with its own catch, matching STEP 4's
    // safety envelope exactly (never awaited, never blocks or fails
    // registration, never rolled back) and architecture rule 9 (no ordering
    // dependency between unrelated cross-module writes). Shared failure
    // handling lives in reportWikiProvisioningFailure below so the two calls
    // don't hand-copy the same log/callback shape (code-review finding).
    void this.deps.wikiIngressIssuer
      .provision({ tenantId: tenant.id, ingressKey: tenant.key })
      .catch((cause: unknown) => this.reportWikiProvisioningFailure(tenant.id, "ingress", "provision wiki ingress", cause));
    void this.deps.wikiTenantConfigWriter
      .upsertTenantConfig(tenant.id, "internal", "active")
      .catch((cause: unknown) => this.reportWikiProvisioningFailure(tenant.id, "tenant-config", "onboard wiki tenant config", cause));

    return { tenantId: tenant.id, userId: user.id };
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
