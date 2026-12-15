// lexlegis law: self-hosted license state machine (spec-licensing.md Decisions 1-3).
// Real RefreshLicenseState + SelfHostedTokenSource + LicenseStatusProviderImpl over fakes at
// the ports. The oracle is a small transition table plus an independent 30-day derive; the
// "reason + since" half of the model does restate the transition rules, so the row-level
// properties (watermark, rollback, unreachable, local-wins, tamper) carry the independent weight.
// Spec Decision 3 is stated as an invariant rather than modelled: while not valid, notValidSince
// never moves later (whatever the reason does) until a valid period intervenes.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { LicenseStatusProviderImpl } from "../packages/licensing/src/app/license-status-provider-impl.ts";
import { RefreshLicenseState } from "../packages/licensing/src/app/refresh-license-state.ts";
import { SelfHostedTokenSource } from "../packages/licensing/src/app/self-hosted-token-source.ts";
import {
  DAY, HOUR, EXPIRED_AT, SECRET, T0, VALID_END, FakeCheckClient, FakeClock, FakeStore, fakeValidator, silenceConsole, tokenOf, type TokenKind,
} from "./license-state-machine-fakes.ts";

type Reason = "not_installed" | "invalid_signature" | "expired" | "revoked" | null;
type Rank = 0 | 1 | 2; // disabled < warning < valid
const rank = (s: string): Rank => (s === "valid" ? 2 : s === "warning" ? 1 : 0);
const LOCAL: Reason[] = ["not_installed", "invalid_signature", "expired"];

// Independent derive: valid unless a past/present since exists; disabled iff elapsed >= 30d.
function derive(since: number | null, reason: Reason, now: number): "valid" | "warning" | "disabled" {
  if (since === null || since > now) return "valid";
  if (reason === null) return "disabled";
  return now - since >= 30 * DAY ? "disabled" : "warning";
}

interface Snap { reason: Reason; since: number | null; highest: number; licenseId: string | null; exists: boolean }

class LicenseStateMachineLaw extends Law {
  clock = new FakeClock();
  store = new FakeStore();
  client = new FakeCheckClient();
  token: TokenKind = "none";
  refresh!: RefreshLicenseState;
  restore: () => void = () => undefined;
  // model
  exists = false; hasId = false; tampered = false; booted = false;
  reason: Reason = null; since: number | null = null; highest = 0;
  // per-step bookkeeping
  prev: Snap = { reason: null, since: null, highest: 0, licenseId: null, exists: false };
  step: { kind: string; res?: string; priorTampered?: boolean; priorReason?: Reason; adoptSince?: number } = { kind: "init" };

  override beforeRun() { this.restore = silenceConsole(); }
  override afterRun() { this.restore(); }

  given() {
    this.clock = new FakeClock();
    this.store = new FakeStore();
    this.client = new FakeCheckClient();
    this.token = "none";
    this.exists = this.hasId = this.tampered = this.booted = false;
    this.reason = null; this.since = null; this.highest = 0;
    this.prev = { reason: null, since: null, highest: 0, licenseId: null, exists: false };
    this.step = { kind: "init" };
    this.mk();
  }

  mk() {
    this.refresh = new RefreshLicenseState({
      licenseValidator: fakeValidator, licenseCheckClient: this.client, deploymentLicenseStore: this.store, clock: this.clock,
      licenseToken: tokenOf(this.token), stateIntegrityTagSecret: SECRET, generateInstanceId: () => "inst-1",
    });
  }

  eNow() { return Math.max(this.clock.ms, this.exists ? this.highest : this.clock.ms); }

  // Model of runCheck: local problem wins; revoked survives a successful local verify.
  async doCheck() {
    this.step = { kind: "check", priorTampered: this.tampered, priorReason: this.tampered ? null : this.reason };
    if (!this.exists) { this.highest = this.clock.ms; this.reason = null; this.since = null; this.hasId = false; }
    if (this.tampered) { this.reason = null; this.since = null; this.hasId = false; }
    const n = this.eNow();
    let local: Reason = null; let localSince: number | null = null;
    if (this.token === "none") { local = "not_installed"; localSince = n; }
    else if (this.token === "bad") { local = "invalid_signature"; localSince = n; }
    else if (this.token === "expired") { local = "expired"; localSince = EXPIRED_AT; }
    else if (n >= VALID_END) { local = "expired"; localSince = VALID_END; }
    else this.hasId = true;
    if (local !== null) {
      // Already-not-valid stays on its clock: the row's stamp is checked against the invariant in
      // check() and adopted there; the model only predicts the stamp when entering from valid.
      if (this.reason !== null && !this.tampered) this.step.adoptSince = localSince!;
      this.reason = local; this.since = localSince;
    }
    else if (this.reason !== "revoked") { this.reason = null; this.since = null; }
    this.highest = n; this.exists = true; this.tampered = false; this.booted = true;
    await this.refresh.runCheck();
  }

  async doPhone(res: "active" | "revoked" | "unreachable") {
    this.step = { kind: "phone", res, priorTampered: this.tampered, priorReason: this.reason };
    this.client.next = res;
    const before = this.client.calls;
    if (this.exists && this.hasId && !this.tampered) {
      const n = this.eNow();
      if (res === "revoked" && this.reason === null) { this.reason = "revoked"; this.since = n; }
      else if (res === "active" && this.reason === "revoked") { this.reason = null; this.since = null; }
      this.highest = n;
    }
    await this.refresh.runPhoneHomeCheck();
    this.step.res = res + (this.client.calls > before ? "+called" : "");
  }

  actions() {
    return [
      action("advance", { hours: Gen.int(-900, 900) }, ({ hours }) => { this.step = { kind: "advance" }; this.clock.ms += hours * HOUR; }),
      action("jumpToBoundary", { off: Gen.int(-1, 1) }, ({ off }) => { this.step = { kind: "advance" }; this.clock.ms = this.since! + 30 * DAY + off; })
        .when(() => this.since !== null),
      action("runCheck", {}, async () => { await this.doCheck(); }),
      action("phoneHome", { res: Gen.choice(["active", "revoked", "unreachable"] as const) }, async ({ res }) => { await this.doPhone(res); }),
      action("restart", { token: Gen.choice(["none", "valid", "expired", "bad"] as const) }, async ({ token }) => {
        this.token = token; this.mk(); await this.doCheck(); this.step.kind = "restart";
      }),
      action("tamper", {}, () => {
        this.step = { kind: "tamper" };
        if (this.store.row !== null) { this.store.row = { ...this.store.row, stateIntegrityTag: "zz" }; this.tampered = true; }
      }),
    ];
  }

  async check(c: C) {
    const row = this.store.row;
    const s: Snap = { reason: row?.notValidReason ?? null, since: row?.notValidSince?.getTime() ?? null, highest: row?.highestObservedAt.getTime() ?? 0, licenseId: row?.licenseId ?? null, exists: row !== null };
    const p = this.prev; const st = this.step;
    // store row vs model
    c.verify(s.exists === this.exists, `row existence ${s.exists} != model ${this.exists} after ${st.kind}`);
    if (row !== null && st.adoptSince !== undefined && s.reason === this.reason) {
      c.verify(s.since === p.since || s.since === st.adoptSince, `stamp ${s.since} is neither the earlier stamp ${p.since} nor this run's ${st.adoptSince}`);
      this.since = s.since;
    }
    if (row !== null) {
      c.verify(s.reason === this.reason && s.since === this.since, `row (${s.reason}, ${s.since}) != model (${this.reason}, ${this.since}) after ${st.kind} ${st.res ?? ""}`);
      c.verify(s.highest === this.highest, `highestObservedAt ${s.highest} != model ${this.highest}`);
    }
    // watermark never decreases
    c.verify(!p.exists || s.highest >= p.highest, "highestObservedAt decreased");
    // unreachable never changes state (reason, since, licenseId)
    if (st.kind === "phone" && st.res?.startsWith("unreachable")) c.verify(s.reason === p.reason && s.since === p.since && s.licenseId === p.licenseId, "unreachable phone-home changed state");
    // no phone-home call unless a token ever verified (licenseId known)
    if (st.kind === "phone") c.verify(st.res!.includes("+called") === (p.exists && p.licenseId !== null && !st.priorTampered), "phone-home call gating wrong");
    // local problem wins over revoked: a revoked verdict never overwrites a local reason
    if (st.kind === "phone" && st.res === "revoked+called" && st.priorReason !== null && LOCAL.includes(st.priorReason)) c.verify(s.reason === st.priorReason && s.since === p.since, "revoked overwrote a local problem");
    // active clears only revoked
    if (st.kind === "phone" && st.res === "active+called" && st.priorReason !== "revoked") c.verify(s.reason === p.reason && s.since === p.since, "active changed a non-revoked reason");
    // Decision 3: while not valid, notValidSince never moves later, whatever the reason does
    // (token removed, swapped, re-added); only a valid period or a tamper re-derive resets it.
    if (p.reason !== null && s.reason !== null && !st.priorTampered) c.verify(s.since! <= p.since!, `notValidSince moved later ${p.reason} -> ${s.reason}: ${p.since} -> ${s.since}`);
    // tamper: next check re-derives from scratch (never revoked, no stale since)
    if (st.kind === "check" && st.priorTampered) c.verify(s.reason !== "revoked" && s.licenseId === (this.token === "valid" && s.reason === null ? "lic-1" : null), "tampered row not re-derived from scratch");
    // status through the real provider: matches independent derive; never better than at the watermark (rollback)
    if (this.booted) {
      const provider = new LicenseStatusProviderImpl({ licenseSource: new SelfHostedTokenSource(this.refresh), clock: this.clock });
      const got = (await provider.getStatus("t")).state;
      const exp = derive(s.since, s.reason, Math.max(this.clock.ms, s.highest));
      c.verify(got === exp, `getStatus ${got} != derive ${exp} (clock ${this.clock.ms - T0}, since ${s.since === null ? null : s.since - T0}, highest ${s.highest - T0})`);
      c.verify(rank(got) <= rank(derive(s.since, s.reason, s.highest)), "clock rollback improved the derived status");
    }
    this.prev = s;
  }
}

lawTest(() => new LicenseStateMachineLaw());
