// lexlegis law: the optional SSO "groupsClaim" setting on the management plane (spec-tier1-sso-extraction-port.md,
// tenant-guides/sso-directory-plugin.md). The real ConfigureSso / UpdateSsoConfig / GetSsoConfig / DisableSso run
// over a model SsoAdminPort whose semantics follow the port contract: PUT is a full replace, so an omitted
// groupsClaim CLEARS the stored one. Properties, over any sequence of configure, update, get and disable by an
// admin or a member of either of two tenants, with valid, invalid and omitted claim names:
//  - a member can read but never changes a store (ForbiddenError, port untouched);
//  - an invalid claim name is a ValidationError and no port write happens;
//  - what an admin stores is exactly what GetSsoConfig then returns: the claim as sent, or absent when omitted;
//  - a write for tenant A never changes tenant B's claim (the tenant comes from the session only);
//  - the claim name never appears in anything the use cases return except as the config's own groupsClaim.
// Low level: isValidGroupsClaim equals an independent character-wise oracle, and the HTTP request schema agrees
// with it for both POST and PUT, so the two copies of the rule cannot drift.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { SsoAdminPort, SsoOidcConfig } from "@knowhow/tier1-ports";

import { ssoConfigRequestSchema, updateSsoConfigRequestSchema } from "../packages/accounts/src/adapters/http/contract.ts";
import { ConfigureSso, DisableSso, GetSsoConfig, UpdateSsoConfig } from "../packages/accounts/src/app/sso-config.ts";
import { ForbiddenError, ValidationError } from "../packages/accounts/src/domain/errors.ts";
import { isValidGroupsClaim } from "../packages/accounts/src/domain/groups-claim.ts";
import type { Role } from "../packages/accounts/src/domain/role.ts";

const TENANTS = ["tA", "tB"] as const;
// undefined = omitted. Valid first, then the shapes a pasted or hostile value takes.
const CLAIMS = [undefined, "groups", "https://acme.test/groups", "roles:admins", "a".repeat(64), "a".repeat(65), "", " groups", "groups ", "gro ups", "groups\n", "grp\u00e9", "g;r", "../x", "\u0000"];
const FIELDS = { issuer: "https://idp.test", clientId: "cid", clientSecret: "shh", allowedEmailDomain: "acme.test" };

const oracle = (v: string): boolean => v.length >= 1 && v.length <= 64 && [...v].every((ch) => /[A-Za-z0-9_.:/-]/.test(ch) && ch.length === 1);

class SsoGroupsClaimConfigLaw extends Law {
  store = new Map<string, { claim?: string; active: boolean }>();
  writes = 0;
  sent = new Map<string, string | undefined>(); // the law's own model: what the last accepted admin write sent
  violations: string[] = [];

  admin: SsoAdminPort = {
    configure: async (i) => this.put(i),
    update: async (i) => this.put(i),
    getConfig: async (t: string) => {
      const row = this.store.get(t);
      return row ? { ok: true as const, config: this.dto(t, row) } : { ok: false as const, reason: "not_configured" as const };
    },
    disable: async (t: string) => {
      const row = this.store.get(t);
      if (row) row.active = false;
      this.writes++;
      return { ok: true as const };
    },
  } as unknown as SsoAdminPort;

  private dto(t: string, row: { claim?: string; active: boolean }): SsoOidcConfig {
    return { id: `c-${t}`, tenantId: t, issuer: FIELDS.issuer, clientId: FIELDS.clientId, allowedEmailDomain: FIELDS.allowedEmailDomain, ...(row.claim === undefined ? {} : { groupsClaim: row.claim }), ssoEnforced: false, status: row.active ? "active" : "disabled", hasBeenUsedSuccessfully: false, createdAt: "", updatedAt: "" };
  }
  private put(i: { tenantId: string; groupsClaim?: string }) {
    this.writes++;
    const row = { claim: i.groupsClaim, active: true }; // full replace: omitted means cleared
    this.store.set(i.tenantId, row);
    return { ok: true as const, config: this.dto(i.tenantId, row) };
  }

  given() {
    this.store = new Map();
    this.writes = 0;
    this.sent = new Map();
    this.violations = [];
  }

  private row(t: string) {
    return JSON.stringify(this.store.get(t) ?? null);
  }

  private snapshot() {
    return JSON.stringify([...this.store.entries()].sort());
  }

  actions() {
    const who = { tenant: Gen.choice([...TENANTS]), role: Gen.choice<Role[]>(["admin", "member"]), claim: Gen.choice(CLAIMS) };
    const write = (name: "configure" | "update") =>
      action(name, who, async ({ tenant, role, claim }) => {
        const before = this.snapshot();
        const writesBefore = this.writes;
        const prior = Object.fromEntries(TENANTS.map((t) => [t, this.row(t)]));
        const input = { actingRole: role, tenantId: tenant, ...FIELDS, ...(claim === undefined ? {} : { groupsClaim: claim }) };
        const uc = name === "configure" ? new ConfigureSso({ admin: this.admin }) : new UpdateSsoConfig({ admin: this.admin });
        try {
          await uc.execute(input);
        } catch (e) {
          const expected = role === "member" ? ForbiddenError : ValidationError;
          if (!(e instanceof expected) || (role === "admin" && claim !== undefined && oracle(claim))) this.violations.push(`${name} ${role} ${JSON.stringify(claim)} threw ${String(e)}`);
          if (this.snapshot() !== before || this.writes !== writesBefore) this.violations.push(`${name} ${role} ${JSON.stringify(claim)} was refused but changed the store`);
          return;
        }
        if (role === "member") this.violations.push(`${name} by a member succeeded`);
        this.sent.set(tenant, claim);
        if (claim !== undefined && !oracle(claim)) this.violations.push(`${name} accepted invalid claim ${JSON.stringify(claim)}`);
        for (const t of TENANTS) if (t !== tenant && this.row(t) !== prior[t]) this.violations.push(`${name} for ${tenant} changed ${t}`);
      });
    return [
      write("configure"),
      write("update"),
      action("read", who, async ({ tenant, role }) => {
        const r = await new GetSsoConfig({ admin: this.admin }).execute({ actingRole: role, tenantId: tenant });
        const row = this.store.get(tenant);
        if (!row) return void (r.ok && this.violations.push(`read invented a config for ${tenant}`));
        if (!r.ok) return void this.violations.push(`read of ${tenant} failed`);
        if (r.config.groupsClaim !== this.sent.get(tenant)) this.violations.push(`read ${tenant} gave ${JSON.stringify(r.config.groupsClaim)}, admin last sent ${JSON.stringify(this.sent.get(tenant))}`);
        if (row.claim === undefined && "groupsClaim" in r.config) this.violations.push("an absent claim is echoed as a key");
      }),
      action("disable", who, async ({ tenant, role }) => {
        const before = this.snapshot();
        try {
          await new DisableSso({ admin: this.admin }).execute({ actingRole: role, tenantId: tenant });
        } catch (e) {
          if (role === "admin" || !(e instanceof ForbiddenError) || this.snapshot() !== before) this.violations.push(`disable ${role} threw or changed state: ${String(e)}`);
        }
      }),
      action("ruleAgrees", { v: Gen.choice(CLAIMS.filter((c): c is string => c !== undefined)), extra: Gen.choice(["", "x", "-", "\u00e9", " ", "\n", "a".repeat(64)]) }, ({ v, extra }) => {
        const s = v + extra;
        const expected = oracle(s);
        if (isValidGroupsClaim(s) !== expected) this.violations.push(`isValidGroupsClaim(${JSON.stringify(s)}) != oracle ${expected}`);
        const body = { ...FIELDS, groupsClaim: s };
        if (ssoConfigRequestSchema.safeParse(body).success !== expected) this.violations.push(`POST schema disagrees on ${JSON.stringify(s)}`);
        if (updateSsoConfigRequestSchema.safeParse(body).success !== expected) this.violations.push(`PUT schema disagrees on ${JSON.stringify(s)}`);
        if (!ssoConfigRequestSchema.safeParse(FIELDS).success) this.violations.push("a body without groupsClaim was refused");
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new SsoGroupsClaimConfigLaw());
