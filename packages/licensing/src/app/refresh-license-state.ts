// The self-hosted core state machine (spec-licensing.md Decisions 1-3). Runs
// entirely offline except for `runPhoneHomeCheck`'s single network call —
// the composition root (apps/server/src/main.ts) is responsible for calling
// `runCheck()` once, synchronously, at boot (readiness gate), and for
// wrapping both public methods in its own `IntervalScheduler` instance for
// the recurring weekly cycle (this module stays a true leaf — see
// spec-licensing.md Decision 4 and this package's zero package.json
// dependencies — so it must NOT import connectors/runtime's scheduler).
//
// Both public "do a check" methods share one read-verify-write shape
// (`readBaseState` below): read the persisted row, treat a missing row as a
// genuine first-ever boot, verify the row's `state_integrity_tag` (Decision
// 3's 2026-08-04 anti-tamper mechanism) and discard the not-valid columns if
// it fails to verify, then compute `effectiveNow` off the row's
// anti-rollback watermark before either half runs its own logic.

import { randomUUID } from "node:crypto";

import type { Clock } from "../domain/clock.js";
import { deriveLicenseStatus } from "../domain/derive-license-status.js";
import type { DeploymentLicenseStore, PersistedDeploymentState } from "../domain/deployment-license-store.js";
import { effectiveNow } from "../domain/effective-now.js";
import { computeIntegrityTag, verifyIntegrityTag } from "../domain/integrity-tag.js";
import type { LicenseCheckClient } from "../domain/license-check-client.js";
import type { LicenseStatus, NotValidReason } from "../domain/license-status.js";
import type { LicenseValidator } from "../domain/license-validator.js";
import type { RawEntitlement } from "../domain/raw-entitlement.js";

/** Payload of {@link RefreshLicenseStateDeps.onStateTransition} — exactly the
 * fields the sibling `console.info("licensing: state transition", ...)` line
 * logs, as plain data (architecture rule 10). */
export interface LicenseStateTransition {
  previousReason: NotValidReason | null;
  previousState: LicenseStatus["state"];
  newReason: NotValidReason | null;
  newState: LicenseStatus["state"];
}

export interface RefreshLicenseStateDeps {
  licenseValidator: LicenseValidator;
  licenseCheckClient: LicenseCheckClient;
  deploymentLicenseStore: DeploymentLicenseStore;
  clock: Clock;
  /** The resolved `LICENSING_LICENSE_TOKEN`/`_FILE` value, or `undefined` if none configured. Env-var-vs-file precedence is resolved at the composition root, never here. */
  licenseToken: string | undefined;
  /** Build-time HMAC secret backing `state_integrity_tag` (Decision 3). */
  stateIntegrityTagSecret: string;
  /** Overridable for deterministic tests; defaults to `crypto.randomUUID`. */
  generateInstanceId?: () => string;
  /**
   * Called on EVERY `persist()` (both the boot/weekly local check and the
   * phone-home check), with the same payload the sibling `console.info`
   * state-transition line carries — so the composition root can increment a
   * real OTel counter (`licensing_state_transition_total`) without this
   * package importing `@opentelemetry/api` (spec-licensing.md Decision 4's
   * "true leaf": licensing/ has zero npm dependencies). Optional: omitting
   * it changes nothing, exactly as `TenantEntitlementReconciliation`'s
   * `onOrphanedTenant` callback establishes for apps/server's own job.
   *
   * "Transition" is the log line's name, not a filter — it fires whether or
   * not the state actually changed; the composition root decides whether to
   * label/report unchanged runs.
   */
  onStateTransition?: (info: LicenseStateTransition) => void;
  /**
   * Called once per completed `runPhoneHomeCheck` network round-trip, with
   * the raw result — the "second counter... labeled active/revoked/
   * unreachable" from spec-licensing.md's Observability section. Same
   * optional-callback rationale as `onStateTransition` above.
   */
  onPhoneHomeResult?: (result: "active" | "revoked" | "unreachable") => void;
}

type SelfHostedReason = PersistedDeploymentState["notValidReason"];

interface LocalCheckResult {
  reason: SelfHostedReason;
  notValidSince: Date | null;
  /** Set only when this run's local verify succeeded (`ok: true`). */
  observedLicenseId?: string;
}

export class RefreshLicenseState {
  private readonly licenseValidator: LicenseValidator;
  private readonly licenseCheckClient: LicenseCheckClient;
  private readonly deploymentLicenseStore: DeploymentLicenseStore;
  private readonly clock: Clock;
  private readonly licenseToken: string | undefined;
  private readonly stateIntegrityTagSecret: string;
  private readonly generateInstanceId: () => string;
  private readonly onStateTransition: (info: LicenseStateTransition) => void;
  private readonly onPhoneHomeResult: (result: "active" | "revoked" | "unreachable") => void;

  private cachedRawEntitlement: RawEntitlement | undefined;

  constructor(deps: RefreshLicenseStateDeps) {
    this.licenseValidator = deps.licenseValidator;
    this.licenseCheckClient = deps.licenseCheckClient;
    this.deploymentLicenseStore = deps.deploymentLicenseStore;
    this.clock = deps.clock;
    this.licenseToken = deps.licenseToken;
    this.stateIntegrityTagSecret = deps.stateIntegrityTagSecret;
    this.generateInstanceId = deps.generateInstanceId ?? randomUUID;
    this.onStateTransition = deps.onStateTransition ?? (() => undefined);
    this.onPhoneHomeResult = deps.onPhoneHomeResult ?? (() => undefined);
  }

  /**
   * No-I/O read of the last state either `runCheck` or `runPhoneHomeCheck`
   * wrote (Ports: "no per-request I/O" — this is what `SelfHostedTokenSource`
   * calls on every `getStatus`). Throws if called before the first
   * `runCheck()` has completed — the composition root must always `await`
   * one `runCheck()` at boot before wiring `SelfHostedTokenSource` to serve
   * requests; there is no valid in-memory state before that.
   */
  getCachedRawEntitlement(): RawEntitlement {
    if (this.cachedRawEntitlement === undefined) {
      throw new Error(
        "RefreshLicenseState.getCachedRawEntitlement() called before any runCheck() completed — the composition root must await one runCheck() at boot first.",
      );
    }
    return this.cachedRawEntitlement;
  }

  /**
   * The boot-time synchronous verification, and the offline half re-run at
   * the start of each weekly cycle. Never calls `licenseCheckClient.check`
   * (Decision 2: "the process never blocks readiness on a network
   * round-trip") — that is `runPhoneHomeCheck`'s job alone.
   */
  async runCheck(): Promise<void> {
    const { base, eNow } = await this.readBaseState();
    const previousRaw: RawEntitlement = { notValidSince: base.notValidSince, notValidReason: base.notValidReason };

    const localResult = this.evaluateLocal(eNow);

    // A local problem always wins and overwrites whatever was persisted
    // (including a prior 'revoked' from phone-home) — a locally-verified
    // expired/invalid token is a stronger, more current signal than a
    // possibly-stale revocation record. Only the absence of a local problem
    // falls through to phone-home-owned state ('revoked' survives a merely
    // successful signature check; only the next phone-home clears it).
    let finalNotValidSince: Date | null;
    let finalNotValidReason: SelfHostedReason;
    if (localResult.reason !== null) {
      // Already not valid: the reason may change (e.g. expired -> not_installed
      // after the token is removed) but the clock must not restart (Decision
      // 3). Keep the earlier of stored/new, so re-adding an expired token
      // after a removal can't move the stamp later either. Only a valid
      // base (reason null) stamps the fresh value.
      finalNotValidSince = base.notValidReason !== null && base.notValidSince !== null && base.notValidSince < localResult.notValidSince!
        ? base.notValidSince
        : localResult.notValidSince;
      finalNotValidReason = localResult.reason;
    } else if (base.notValidReason === "revoked") {
      finalNotValidSince = base.notValidSince;
      finalNotValidReason = "revoked";
    } else {
      finalNotValidSince = null;
      finalNotValidReason = null;
    }

    const newState: PersistedDeploymentState = {
      ...base,
      licenseToken: this.licenseToken ?? null,
      licenseId: localResult.observedLicenseId ?? base.licenseId,
      notValidSince: finalNotValidSince,
      notValidReason: finalNotValidReason,
      highestObservedAt: eNow,
    };

    await this.persist(newState, previousRaw, eNow);
  }

  /**
   * The weekly (and first-fired-shortly-after-boot, by the composition
   * root's scheduler, not by this class) network phone-home cycle.
   */
  async runPhoneHomeCheck(): Promise<void> {
    const { base, eNow } = await this.readBaseState();

    // No token has ever verified successfully, so there is no licenseId to
    // phone home about.
    if (base.licenseId === null) {
      return;
    }

    const previousRaw: RawEntitlement = { notValidSince: base.notValidSince, notValidReason: base.notValidReason };
    const result = await this.licenseCheckClient.check(base.licenseId, base.instanceId);

    let finalNotValidSince = base.notValidSince;
    let finalNotValidReason = base.notValidReason;

    if (result.result === "unreachable") {
      // Load-bearing property (spec-licensing.md's own callout): an
      // unreachable phone-home result never advances notValidSince — leave
      // both columns completely untouched.
    } else if (result.result === "revoked") {
      // Mirrors runCheck()'s own rule ("a local problem always wins... a
      // locally-verified expired/invalid token is a stronger, more current
      // signal than a possibly-stale revocation record"): a 'revoked' result
      // must not stomp on an existing local-check-owned reason
      // (not_installed/expired/invalid_signature) here either, or a
      // confirmed-disabled deployment would get reset to a fresh 30-day
      // warning window on every unrelated phone-home revoke. Only apply it
      // when there is no local problem already recorded, or the prior reason
      // is already 'revoked' (in which case notValidSince is preserved, not
      // reset).
      if (base.notValidReason === null || base.notValidReason === "revoked") {
        finalNotValidReason = "revoked";
        finalNotValidSince = base.notValidReason === "revoked" ? base.notValidSince : eNow;
      }
    } else if (base.notValidReason === "revoked") {
      // 'active': only a prior 'revoked' is phone-home's to clear. An
      // 'active' result never overrides a local-check-owned problem like
      // 'expired' — those are unrelated concerns.
      finalNotValidSince = null;
      finalNotValidReason = null;
    }

    const newState: PersistedDeploymentState = {
      ...base,
      licenseToken: this.licenseToken ?? null,
      notValidSince: finalNotValidSince,
      notValidReason: finalNotValidReason,
      highestObservedAt: eNow,
      lastPhoneHomeAt: this.clock.now(),
      lastPhoneHomeResult: result.result,
    };

    await this.persist(newState, previousRaw, eNow);

    // A second, distinct signal from the state transition above — the raw
    // phone-home result itself (Observability: "a second counter... labeled
    // active/revoked/unreachable").
    console.info("licensing: phone-home result", { result: result.result, licenseId: base.licenseId, instanceId: base.instanceId });
    this.onPhoneHomeResult(result.result);
  }

  private evaluateLocal(eNow: Date): LocalCheckResult {
    if (this.licenseToken === undefined) {
      // Restart-proof stamping is runCheck's job (it keeps the earlier stamp
      // whenever the base is already not valid).
      return { reason: "not_installed", notValidSince: eNow };
    }

    const verifyResult = this.licenseValidator.verify(this.licenseToken, eNow);
    if (verifyResult.ok) {
      return { reason: null, notValidSince: null, observedLicenseId: verifyResult.license.licenseId };
    }
    if (verifyResult.reason === "expired") {
      // Decision 3's dating rule: always the token's own notAfter, never
      // eNow, never "first observed" — fully deterministic from the token
      // itself on every run, unlike the other reasons.
      return { reason: "expired", notValidSince: verifyResult.notAfter };
    }
    return { reason: "invalid_signature", notValidSince: eNow };
  }

  private async readBaseState(): Promise<{ base: PersistedDeploymentState; eNow: Date }> {
    const persisted = await this.deploymentLicenseStore.read();
    let base: PersistedDeploymentState;

    if (persisted === null) {
      // The app cannot distinguish a genuine first-ever boot from a wiped
      // table using only its own database (Decision 3) — logged at error
      // severity so a fleet's aggregate log volume surfaces the rare
      // legitimate case from the suspicious one.
      console.error("licensing: no deployment_state row found — inserting a fresh row as if this were a genuine first-ever boot");
      const instanceId = this.generateInstanceId();
      const highestObservedAt = this.clock.now();
      base = {
        licenseToken: this.licenseToken ?? null,
        licenseId: null,
        notValidSince: null,
        notValidReason: null,
        lastPhoneHomeAt: null,
        lastPhoneHomeResult: null,
        instanceId,
        highestObservedAt,
        stateIntegrityTag: computeIntegrityTag({ licenseId: null, notValidSince: null, notValidReason: null }, this.stateIntegrityTagSecret),
      };
    } else {
      const verifies = verifyIntegrityTag(
        { licenseId: persisted.licenseId, notValidSince: persisted.notValidSince, notValidReason: persisted.notValidReason },
        this.stateIntegrityTagSecret,
        persisted.stateIntegrityTag,
      );
      if (verifies) {
        base = persisted;
      } else {
        console.error("licensing: state_integrity_tag mismatch on deployment_state row — row may have been tampered with, re-deriving from scratch", {
          instanceId: persisted.instanceId,
        });
        // instanceId/highestObservedAt are NOT covered by the tag and are
        // deliberately kept — discarding highestObservedAt would defeat the
        // anti-rollback watermark.
        //
        // NOT a bug that this restarts the not_installed/invalid_signature/
        // revoked 30-day clock from eNow rather than preserving the
        // original notValidSince: spec-licensing.md's "Row deletion is a
        // different, only partially closable attack" section explicitly
        // specs this exact outcome — a tampered-and-discarded row is
        // deliberately treated "exactly as if no persisted state existed",
        // the same as genuine deletion, because the app has no other source
        // of truth to re-derive the original timestamp from. Pinned by
        // refresh-license-state.test.ts's "discards persisted
        // notValidSince/notValidReason on a state_integrity_tag mismatch"
        // case. The mitigation is operational (this error log feeding
        // alerting), not a code fix — see that spec section in full before
        // changing this.
        base = { ...persisted, licenseId: null, notValidSince: null, notValidReason: null };
      }
    }

    const eNow = effectiveNow(this.clock.now(), base.highestObservedAt);
    return { base, eNow };
  }

  private async persist(newState: PersistedDeploymentState, previousRaw: RawEntitlement, eNow: Date): Promise<void> {
    const stateIntegrityTag = computeIntegrityTag(
      { licenseId: newState.licenseId, notValidSince: newState.notValidSince, notValidReason: newState.notValidReason },
      this.stateIntegrityTagSecret,
    );
    const finalState: PersistedDeploymentState = { ...newState, stateIntegrityTag };

    await this.deploymentLicenseStore.write(finalState);

    const newRaw: RawEntitlement = {
      notValidSince: finalState.notValidSince,
      notValidReason: finalState.notValidReason,
      highestObservedAt: finalState.highestObservedAt,
    };
    this.cachedRawEntitlement = newRaw;

    const previousStatus = deriveLicenseStatus(previousRaw, eNow);
    const newStatus = deriveLicenseStatus(newRaw, eNow);
    const transition: LicenseStateTransition = {
      previousReason: previousRaw.notValidReason,
      previousState: previousStatus.state,
      newReason: newRaw.notValidReason,
      newState: newStatus.state,
    };
    console.info("licensing: state transition", transition);
    this.onStateTransition(transition);
  }
}
