// lexlegis law (stateful property test), DATABASE-BACKED: SSO enforcement under concurrency
// (spec-sso.md R11, amendment P8). An admin save lands while a callback, or another admin save, is
// waiting on the IdP.
//
// Property, after every step: the config is marked tested, or enforced, only if a sign-in really
// exchanged a code with its CURRENT issuer.
// LIMIT: interleaves at the IdP calls only, over one connection; not between two SQL statements.
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { randomUUID } from "node:crypto";

import { action, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { it } from "vitest";

import { testDatabaseGate } from "./db-support.ts";
import { FakeIdp, muteSsoAuditLog, openSso, REDIRECT_URI, type Sso } from "./sso-support.ts";

class SsoEnforcementRaceLaw extends Law {
  s!: Sso;
  idp = new FakeIdp();
  unmute?: () => void;
  tag = "";
  tenantId = "";
  signedInWith = new Set<string>(); // issuers a sign-in really exchanged a code with (the client id never changes here)
  issuer = 0;

  override async beforeRun() {
    this.unmute = muteSsoAuditLog();
    this.idp = new FakeIdp();
    this.s = await openSso(this.idp.client);
    this.tag = randomUUID();
    this.tenantId = await this.s.tenant("race");
    await this.s.configure.execute(this.record(0));
    this.issuer = 0;
    this.signedInWith = new Set();
  }
  override async afterRun() {
    await this.s?.tx.rollback();
    this.unmute?.();
  }
  override runs() { return 30; }
  override maxActions() { return 8; }
  given() {}

  url(i: number) { return `https://idp${i}-${this.tag}.test`; }
  record(i: number) {
    return { actingRole: "admin" as const, tenantId: this.tenantId, issuer: this.url(i), clientId: "client", clientSecret: "x", allowedEmailDomain: `co-${this.tag}.test` };
  }
  async save(i: number, ssoEnforced?: boolean) {
    try {
      await this.s.update.execute({ ...this.record(i), ssoEnforced });
      this.issuer = i;
    } catch (e) {
      if ((e as Error).name !== "SsoEnforcementNotAllowedError") throw e;
    }
  }
  async signIn(adminSavesDuringExchange: boolean) {
    const issuer = this.url(this.issuer);
    const started = await this.s.start.execute({ tenantId: this.tenantId, issuer, clientId: "client" });
    const code = this.idp.codeFor(started.startUrl, { subject: "sub", email: `jo@co-${this.tag}.test`, emailVerified: true });
    if (adminSavesDuringExchange) this.idp.duringExchange = () => this.save(1 - this.issuer);
    const res = await this.s.complete.execute({ state: new URL(started.startUrl).searchParams.get("state")!, authorizationCode: code, browserBinding: started.browserBinding.secret, redirectUri: REDIRECT_URI });
    if (res.ok) this.signedInWith.add(issuer);
  }

  actions() {
    return [
      action("signIn", {}, () => this.signIn(false)),
      action("signInWhileAdminChangesIssuer", {}, () => this.signIn(true)),
      action("changeIssuer", {}, () => this.save(1 - this.issuer)),
      action("enforce", {}, () => this.save(this.issuer, true)),
      // Admin B changes the issuer while admin A's "enable enforcement" save is in discovery.
      action("enforceNewIssuerWhileOtherAdminSavesIt", {}, async () => {
        const next = 1 - this.issuer;
        this.idp.duringDiscovery = () => this.save(next);
        await this.save(next, true);
        this.idp.duringDiscovery = undefined;
      }),
    ];
  }

  async check(c: C) {
    const row = (await this.s.configs.findByTenantId(this.tenantId))!;
    c.verify(!row.ssoEnforced || this.signedInWith.has(row.issuer), "enforced although nobody ever signed in with the current issuer");
    c.verify(!row.hasBeenUsedSuccessfully || this.signedInWith.has(row.issuer), "marked tested although nobody ever signed in with the current issuer");
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new SsoEnforcementRaceLaw());
} else {
  it.skip(`sso_enforcement_race law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
