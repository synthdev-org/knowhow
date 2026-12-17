// lexlegis law (stateful property test), DATABASE-BACKED: OIDC email-domain claims (spec-sso.md
// amendment P2, plan-fix-tenant-sso.md Phase 1), over the REAL ConfigureOidc / UpdateOidcConfig /
// DisableOidc and the REAL PgOidcConfigRepository (migration 0007's partial unique index).
//
// Properties, after every step:
//  - at most one active config per domain (case, trailing dot and spaces do not make a second one);
//  - no config ever holds a public mail domain;
//  - each call fails exactly as the model says (invalid/public, already configured, taken, not found)
//    and every tenant's stored domain and status equal the model;
//  - a domain resolves to its active claimant, or to nothing.
// LIMIT: sequential only (the concurrent claim is what the unique index is for).
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { it } from "vitest";

import { testDatabaseGate } from "./db-support.ts";
import { FakeIdp, openSso, type Sso } from "./sso-support.ts";

// The oracle's own list: deliberately not imported from the code under test.
const PUBLIC = ["gmail.com", "yahoo.com", "proton.me"];
const INVALID = ["nodot", "someone@corp.test"];

interface MConfig { domain: string; status: "active" | "disabled" }

class SsoDomainClaimsLaw extends Law {
  s!: Sso;
  tag = "";
  tenants: string[] = [];
  configs: (MConfig | undefined)[] = [];
  problems: string[] = [];

  override async beforeRun() {
    this.s = await openSso(new FakeIdp().client);
    this.tag = randomUUID();
    this.tenants = [];
    for (let t = 0; t < 3; t++) this.tenants.push(await this.s.tenant(`claim-${t}`));
    this.configs = [undefined, undefined, undefined];
    this.problems = [];
  }

  override async afterRun() {
    await this.s?.tx.rollback();
  }

  override runs() { return 40; }
  override maxActions() { return 14; }

  given() {}

  company() { return [`a-${this.tag}.test`, `b-${this.tag}.test`]; }

  /** What an admin might type, and the domain it means (null: must be refused). */
  typed(i: number): { input: string; domain: string | null } {
    const [a, b] = this.company() as [string, string];
    const all = [
      { input: a, domain: a },
      { input: `  ${a.toUpperCase()}. `, domain: a },
      { input: b, domain: b },
      ...PUBLIC.map((d) => ({ input: d, domain: null })),
      { input: " GMail.COM. ", domain: null },
      ...INVALID.map((d) => ({ input: d, domain: null })),
    ];
    return all[i % all.length]!;
  }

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

  private takenByOther(t: number, domain: string) {
    return this.configs.some((c, j) => j !== t && c?.status === "active" && c.domain === domain);
  }

  private record(t: number) {
    return { actingRole: "admin" as const, tenantId: this.tenants[t]!, issuer: "https://idp.test", clientId: "client", clientSecret: "x" };
  }

  actions() {
    // Company domains are drawn as often as all the refused inputs together.
    const args = { tenant: Gen.int(0, 2), domain: Gen.choice([0, 1, 2, 0, 1, 2, 3, 4, 5, 6, 7, 8]) };
    return [
      action("configure", args, async ({ tenant: t, domain: i }) => {
        const { input, domain } = this.typed(i);
        const expected = domain === null ? "ValidationError" : this.configs[t] ? "OidcConfigAlreadyExistsError" : this.takenByOther(t, domain) ? "OidcDomainTakenError" : "ok";
        const ok = await this.attempt(`configure(t${t}, ${input})`, expected, () => this.s.configure.execute({ ...this.record(t), allowedEmailDomain: input }));
        if (ok) this.configs[t] = { domain: domain!, status: "active" };
      }),
      action("update", args, async ({ tenant: t, domain: i }) => {
        const { input, domain } = this.typed(i);
        const expected = domain === null ? "ValidationError" : !this.configs[t] ? "OidcConfigNotFoundError" : this.takenByOther(t, domain) ? "OidcDomainTakenError" : "ok";
        const ok = await this.attempt(`update(t${t}, ${input})`, expected, () => this.s.update.execute({ ...this.record(t), allowedEmailDomain: input }));
        if (ok) this.configs[t] = { domain: domain!, status: "active" };
      }),
      action("disable", { tenant: Gen.int(0, 2) }, async ({ tenant: t }) => {
        const expected = this.configs[t] ? "ok" : "OidcConfigNotFoundError";
        const ok = await this.attempt(`disable(t${t})`, expected, () => this.s.disable.execute({ actingRole: "admin", tenantId: this.tenants[t]! }));
        if (ok) this.configs[t]!.status = "disabled";
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    const { rows } = await this.s.pool.query("SELECT tenant_id, lower(allowed_email_domain::text) AS domain, status FROM accounts.oidc_config WHERE tenant_id = ANY($1)", [this.tenants]);
    const active = rows.filter((r: any) => r.status === "active").map((r: any) => r.domain);
    c.verify(new Set(active).size === active.length, `two active configs share a domain: ${active.join()}`);
    c.verify(rows.every((r: any) => !PUBLIC.includes(r.domain.trim().replace(/\.+$/, ""))), "a public mail domain is claimed");
    this.tenants.forEach((tenantId, t) => {
      const row = rows.find((r: any) => r.tenant_id === tenantId);
      const m = this.configs[t];
      c.verify(row?.domain === m?.domain && row?.status === m?.status, `t${t}: db ${row?.domain}/${row?.status} vs model ${m?.domain}/${m?.status}`);
    });
    for (const domain of this.company()) {
      const t = this.configs.findIndex((m) => m?.status === "active" && m.domain === domain);
      const found = await this.s.configs.findByAllowedDomain(domain.toUpperCase());
      c.verify(found?.tenantId === this.tenants[t], `${domain} resolves to the wrong tenant`);
    }
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new SsoDomainClaimsLaw());
} else {
  it.skip(`sso_domain_claims law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
