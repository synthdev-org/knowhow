// lexlegis law (stateful property test), DATABASE-BACKED: SSO enforcement (spec-sso.md R11/R12,
// amendment P8/P9), over the REAL ConfigureOidc / UpdateOidcConfig / DisableOidc / Login /
// StartOidcLogin / CompleteOidcLogin and the REAL Postgres adapters. The fake IdP binds each code to
// the issuer and client id it was minted for, so a sign-in started before a change fails after it.
//
// Properties, after every step:
//  - enforcement is on only if someone signed in by SSO with the CURRENT issuer, client id, secret and
//    domain since any of them (the domain ignoring case) was last changed, or the config re-enabled;
//  - with an active enforced config, password login is refused (sso_required) and mints no session;
//    otherwise a right password signs in;
//  - a sign-in that exchanged under an earlier secret does not mark the config tested;
//  - the stored issuer, client id, domain, status, tested and enforced flags equal the model.
// LIMIT: sequential only. A save that lands during an IdP call is sso-enforcement-race.test.ts.
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { it } from "vitest";

import { testDatabaseGate } from "./db-support.ts";
import { FakeIdp, muteSsoAuditLog, openSso, REDIRECT_URI, type Sso } from "./sso-support.ts";

interface MConfig { issuer: number; client: number; secret: number; domain: number; active: boolean; tested: boolean; enforced: boolean }
interface Pending { state: string; binding: string; code: string; issuer: number; client: number }

class SsoEnforcementLaw extends Law {
  s!: Sso;
  idp = new FakeIdp();
  unmute?: () => void;
  tag = "";
  tenantId = "";
  cfg?: MConfig;
  pending: Pending[] = [];
  sessions = 0;
  linked = new Set<number>(); // issuers the admin's identity is linked under: no domain gate after that
  problems: string[] = [];

  override async beforeRun() {
    this.unmute = muteSsoAuditLog();
    this.idp = new FakeIdp();
    this.s = await openSso(this.idp.client);
    this.tag = randomUUID();
    this.tenantId = await this.s.tenant("enforce");
    await this.s.users.insert({ tenantId: this.tenantId, email: this.email(), passwordHash: "h:right", role: "admin" });
    // Every run starts configured: an enforced state is several steps deep even so.
    await this.s.configure.execute(this.record(0, 0, 0, 0));
    this.cfg = { issuer: 0, client: 0, secret: 0, domain: 0, active: true, tested: false, enforced: false };
    this.pending = [];
    this.sessions = 0;
    this.linked = new Set();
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

  // Domain 1 belongs to nobody who signs in here.
  domain(i: number) { return i === 0 ? `co-${this.tag}.test` : `other-${this.tag}.test`; }

  record(issuer: number, client: number, secret: number, domain: number, upper = false) {
    return { actingRole: "admin" as const, tenantId: this.tenantId, issuer: this.issuer(issuer), clientId: `client-${client}`, clientSecret: `secret-${secret}`, allowedEmailDomain: upper ? this.domain(domain).toUpperCase() : this.domain(domain) };
  }

  async startSso() {
    const m = this.cfg!;
    const started = await this.s.start.execute({ tenantId: this.tenantId, issuer: this.issuer(m.issuer), clientId: `client-${m.client}` });
    const code = this.idp.codeFor(started.startUrl, { subject: "sub", email: this.email(), emailVerified: true });
    this.pending.push({ state: new URL(started.startUrl).searchParams.get("state")!, binding: started.browserBinding.secret, code, issuer: m.issuer, client: m.client });
  }

  async completeSso(i: number) {
    const [attempt] = this.pending.splice(i, 1);
    const m = this.cfg!;
    const expected = m.active && attempt!.issuer === m.issuer && attempt!.client === m.client && (this.linked.has(m.issuer) || m.domain === 0);
    const res = await this.s.complete.execute({ state: attempt!.state, authorizationCode: attempt!.code, browserBinding: attempt!.binding, redirectUri: REDIRECT_URI });
    if (res.ok !== expected) this.problems.push(`completeSso: ok=${res.ok}, expected ${expected}`);
    if (res.ok) {
      this.sessions++;
      // Only the IdP address's own domain is proven; a linked identity signs in under any.
      if (m.domain === 0) m.tested = true;
      this.linked.add(m.issuer);
    }
  }

  async save(issuer: number, client: number, secret: number, domain: number, ssoEnforced: boolean | undefined, upper = false) {
    const m = this.cfg!;
    const expected = ssoEnforced && !m.tested ? "SsoEnforcementNotAllowedError" : "ok";
    const ok = await this.attempt(`update(enforce=${ssoEnforced})`, expected, () => this.s.update.execute({ ...this.record(issuer, client, secret, domain, upper), ssoEnforced }));
    if (!ok) return;
    const retest = issuer !== m.issuer || client !== m.client || secret !== m.secret || domain !== m.domain || !m.active;
    this.cfg = { issuer, client, secret, domain, active: true, tested: m.tested && !retest, enforced: (ssoEnforced ?? m.enforced) && !retest };
  }

  actions() {
    const pair = { issuer: Gen.choice([0, 0, 1]), client: Gen.choice([0, 0, 1]), secret: Gen.choice([0, 0, 1]), domain: Gen.choice([0, 0, 1]) };
    return [
      action("update", { ...pair, enforce: Gen.choice(["keep", "on", "off"]), upper: Gen.choice(["no", "yes"]) }, ({ issuer, client, secret, domain, enforce, upper }) => this.save(issuer, client, secret, domain, enforce === "keep" ? undefined : enforce === "on", upper === "yes")),
      // The admin UI's toggle: the current issuer, client id and domain sent again with enforcement on.
      action("enforce", {}, () => this.save(this.cfg!.issuer, this.cfg!.client, this.cfg!.secret, this.cfg!.domain, true)),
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
      c.verify(!(row.status === "active" && row.ssoEnforced && !m.tested), "enforced although the current issuer, client id and domain were never tested");
      c.verify(
        row.issuer === this.issuer(m.issuer) && row.clientId === `client-${m.client}` && row.allowedEmailDomain.toLowerCase() === this.domain(m.domain) && (row.status === "active") === m.active && row.hasBeenUsedSuccessfully === m.tested && row.ssoEnforced === m.enforced,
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
