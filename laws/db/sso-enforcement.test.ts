// lexlegis law (stateful property test), DATABASE-BACKED: SSO enforcement (spec-sso.md R11/R12,
// amendment P8/P9), over the REAL ConfigureOidc / UpdateOidcConfig / DisableOidc / Login /
// StartOidcLogin / CompleteOidcLogin and the REAL Postgres adapters. The fake IdP binds each code to
// the issuer and client id it was minted for, so a sign-in started before a change fails after it.
//
// Properties, after every step:
//  - enforcement is on only if someone signed in by SSO with the CURRENT issuer and client id since it
//    was last changed or re-enabled;
//  - with an active enforced config, password login is refused (sso_required) and mints no session;
//    otherwise a right password signs in;
//  - the stored issuer, client id, status, tested and enforced flags equal the model.
// LIMIT: sequential only. An admin save that lands while a callback or another save is waiting on the
// IdP is NOT covered here.
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { it } from "vitest";

import { testDatabaseGate } from "./db-support.ts";
import { FakeIdp, muteSsoAuditLog, openSso, REDIRECT_URI, type Sso } from "./sso-support.ts";

interface MConfig { issuer: number; client: number; active: boolean; tested: boolean; enforced: boolean }
interface Pending { state: string; secret: string; code: string; issuer: number; client: number }

class SsoEnforcementLaw extends Law {
  s!: Sso;
  idp = new FakeIdp();
  unmute?: () => void;
  tag = "";
  tenantId = "";
  cfg?: MConfig;
  pending: Pending[] = [];
  sessions = 0;
  problems: string[] = [];

  override async beforeRun() {
    this.unmute = muteSsoAuditLog();
    this.idp = new FakeIdp();
    this.s = await openSso(this.idp.client);
    this.tag = randomUUID();
    this.tenantId = await this.s.tenant("enforce");
    await this.s.users.insert({ tenantId: this.tenantId, email: this.email(), passwordHash: "h:right", role: "admin" });
    // Every run starts configured: an enforced state is several steps deep even so.
    await this.s.configure.execute(this.record(0, 0));
    this.cfg = { issuer: 0, client: 0, active: true, tested: false, enforced: false };
    this.pending = [];
    this.sessions = 0;
    this.problems = [];
  }

  override async afterRun() {
    await this.s?.tx.rollback();
    this.unmute?.();
  }

  override runs() { return 100; }
  override maxActions() { return 16; }

  given() {}

  email() { return `admin@co-${this.tag}.test`; }
  issuer(i: number) { return `https://idp${i}-${this.tag}.test`; }

  private async attempt(label: string, expected: string, run: () => Promise<unknown>): Promise<boolean> {
    let got = "ok";
    try {
      await run();
    } catch (e) {
      got = (e as Error).name;
    }
    if (got !== expected) this.problems.push(`${label}: expected ${expected}, got ${got}`);
    return got === "ok";
  }

  record(issuer: number, client: number) {
    return { actingRole: "admin" as const, tenantId: this.tenantId, issuer: this.issuer(issuer), clientId: `client-${client}`, clientSecret: "x", allowedEmailDomain: `co-${this.tag}.test` };
  }

  async startSso() {
    const m = this.cfg!;
    const started = await this.s.start.execute({ tenantId: this.tenantId, issuer: this.issuer(m.issuer), clientId: `client-${m.client}` });
    const code = this.idp.codeFor(started.startUrl, { subject: "sub", email: this.email(), emailVerified: true });
    this.pending.push({ state: new URL(started.startUrl).searchParams.get("state")!, secret: started.browserBinding.secret, code, issuer: m.issuer, client: m.client });
  }

  async completeSso(i: number) {
    const [attempt] = this.pending.splice(i, 1);
    const m = this.cfg!;
    const expected = m.active && attempt!.issuer === m.issuer && attempt!.client === m.client;
    const res = await this.s.complete.execute({ state: attempt!.state, authorizationCode: attempt!.code, browserBinding: attempt!.secret, redirectUri: REDIRECT_URI });
    if (res.ok !== expected) this.problems.push(`completeSso: ok=${res.ok}, expected ${expected}`);
    if (res.ok) {
      this.sessions++;
      m.tested = true;
    }
  }

  async save(issuer: number, client: number, ssoEnforced: boolean | undefined) {
    const m = this.cfg!;
    const expected = ssoEnforced && !m.tested ? "SsoEnforcementNotAllowedError" : "ok";
    const ok = await this.attempt(`update(enforce=${ssoEnforced})`, expected, () => this.s.update.execute({ ...this.record(issuer, client), ssoEnforced }));
    if (!ok) return;
    const retest = issuer !== m.issuer || client !== m.client || !m.active;
    this.cfg = { issuer, client, active: true, tested: m.tested && !retest, enforced: (ssoEnforced ?? m.enforced) && !retest };
  }

  actions() {
    const pair = { issuer: Gen.choice([0, 0, 1]), client: Gen.choice([0, 0, 1]) };
    return [
      action("update", { ...pair, enforce: Gen.choice(["keep", "on", "off"]) }, ({ issuer, client, enforce }) => this.save(issuer, client, enforce === "keep" ? undefined : enforce === "on")),
      // The admin UI's toggle: the current issuer and client id sent again with enforcement on.
      action("enforce", {}, () => this.save(this.cfg!.issuer, this.cfg!.client, true)),
      action("disable", {}, async () => {
        await this.s.disable.execute({ actingRole: "admin", tenantId: this.tenantId });
        this.cfg!.active = false;
      }),
      action("startSso", {}, () => this.startSso()).when(() => this.cfg!.active),
      action("completeSso", { p: Gen.int(0, 9) }, ({ p }) => this.completeSso(p % this.pending.length)).when(() => this.pending.length > 0),
      action("ssoSignIn", {}, async () => {
        await this.startSso();
        await this.completeSso(this.pending.length - 1);
      }).when(() => this.cfg!.active),
      action("passwordLogin", { right: Gen.choice([true, true, false]) }, async ({ right }) => {
        const enforced = !!this.cfg?.active && this.cfg.enforced;
        const res = await this.s.login.execute({ email: this.email(), password: right ? "right" : "wrong" });
        const expected = !right ? "unauthenticated" : enforced ? "sso_required" : "ok";
        const got = res.ok ? "ok" : res.reason;
        if (got !== expected) this.problems.push(`passwordLogin: ${got}, expected ${expected}`);
        if (res.ok) this.sessions++;
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    const row = await this.s.configs.findByTenantId(this.tenantId);
    const m = this.cfg;
    c.verify(!m === !row, "config existence differs from the model");
    if (m && row) {
      c.verify(!(row.status === "active" && row.ssoEnforced && !m.tested), "enforced although the current issuer and client id were never tested");
      c.verify(
        row.issuer === this.issuer(m.issuer) && row.clientId === `client-${m.client}` && (row.status === "active") === m.active && row.hasBeenUsedSuccessfully === m.tested && row.ssoEnforced === m.enforced,
        `db ${row.status}/tested=${row.hasBeenUsedSuccessfully}/enforced=${row.ssoEnforced} vs model active=${m.active}/tested=${m.tested}/enforced=${m.enforced}`,
      );
    }
    const { rows } = await this.s.pool.query("SELECT count(*)::int AS n FROM accounts.session WHERE tenant_id = $1", [this.tenantId]);
    c.verify(rows[0].n === this.sessions, `${rows[0].n} sessions in Postgres, ${this.sessions} successful sign-ins`);
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new SsoEnforcementLaw());
} else {
  it.skip(`sso_enforcement law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
