// Phase 7B law (plan-project-onboarding.md "Laws", 7B; always runs, no database): an installation is only ever bound to a
// tenant that proved it owns it; disconnecting one organisation never affects another; a used `state` is never accepted again.
// The REAL GithubConnectionService runs over the in-memory connection store and a fake GitHub (fakes only at ports).
//
// World: two tenants, each with one admin session and a "GitHub user" who really owns some installation ids (the fake
// answers `/user/installations` from that table, as GitHub does for the user token). Actions start the flow for an account,
// finish the manifest step, and finish the install step with an honest id, a forged id (another tenant's), a replayed state, a
// state replayed from another session or another tenant; and disconnect. Oracles after every step:
//   1. every installation bound to a connection belongs to a tenant that really owns it, and is bound at most once;
//   2. a state that was accepted once is never accepted again (any attempt must be refused, whatever its session or tenant);
//   3. disconnecting one connection leaves every other connection's status, installation and sealed key as they were.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { AesGcmSecretProtector } from "../packages/projects/src/adapters/crypto/aes-gcm-secret-protector.ts";
import { GithubConnectionService } from "../packages/projects/src/app/github-connection-service.ts";
import { GithubTokenService } from "../packages/projects/src/app/github-token-service.ts";
import { FakeGithubApi, InMemoryGithubConnectionStore } from "../packages/projects/src/app/github-test-support.ts";

const TENANTS = ["t-0", "t-1"] as const;
const SESSION = { "t-0": "sess-0", "t-1": "sess-1" } as const;
/** installation ids each tenant's GitHub user truly owns */
const OWNED: Record<string, number[]> = { "t-0": [100, 101, 102], "t-1": [200, 201, 202] };
const ACCOUNTS = ["acme", "globex", "initech"];

interface Pending { tenant: string; account: string; manifestState: string; installState?: string }

class InstallationBindingLaw extends Law {
  store!: InMemoryGithubConnectionStore;
  api!: FakeGithubApi;
  service!: GithubConnectionService;
  n = 0;
  pending: Pending[] = [];
  /** every raw state that was accepted once */
  spent: Array<{ state: string; purpose: "manifest" | "install" }> = [];
  problems: string[] = [];

  given() {
    this.store = new InMemoryGithubConnectionStore();
    this.api = new FakeGithubApi();
    for (const t of TENANTS) this.api.userInstallations.set(`code-${t}`, OWNED[t]!);
    const protector = new AesGcmSecretProtector({ currentKey: Buffer.alloc(32, 7) });
    this.n = 0;
    this.service = new GithubConnectionService({
      store: this.store,
      api: this.api,
      protector,
      tokens: new GithubTokenService({ store: this.store, api: this.api, signer: { sign: async () => "jwt" } }),
      publicBaseUrl: "https://knowhow.example.com",
      apiPath: "/api/accounts",
      newState: () => `state-${++this.n}`,
    });
    this.pending = [];
    this.spent = [];
    this.problems = [];
  }
  override runs() { return 60; }
  override maxActions() { return 20; }

  private pick(i: number) { return this.pending[i % Math.max(this.pending.length, 1)]; }

  private async attempt(run: () => Promise<unknown>): Promise<boolean> {
    try {
      await run();
      return true;
    } catch {
      return false;
    }
  }

  actions() {
    return [
      action("start", { tenant: Gen.choice(TENANTS), account: Gen.choice(ACCOUNTS) }, async ({ tenant, account }) => {
        const started = await this.service.start({ tenantId: tenant, bindingId: SESSION[tenant], accountLogin: account, accountType: "organization" }).catch(() => undefined);
        if (started?.step === "register") this.pending.push({ tenant, account, manifestState: started.state });
      }),
      action("finishManifest", { i: Gen.int(0, 5) }, async ({ i }) => {
        const p = this.pick(i);
        if (!p || p.installState) return;
        this.api.manifest = { ...this.api.manifest, ownerLogin: p.account, slug: `knowhow-${p.account}-${p.tenant}`, appId: 1000 + this.n };
        const next = this.n + 1;
        const ok = await this.attempt(() => this.service.completeManifest({ tenantId: p.tenant, bindingId: SESSION[p.tenant as "t-0"], code: "c", state: p.manifestState }));
        if (ok) {
          this.spent.push({ state: p.manifestState, purpose: "manifest" });
          p.installState = `state-${next}`; // the install state minted by this call (deterministic generator)
        }
      }),
      action("install", { i: Gen.int(0, 5), forge: Gen.bool(), pickOther: Gen.int(0, 2) }, async ({ i, forge, pickOther }) => {
        const p = this.pick(i);
        if (!p?.installState) return;
        const mine = OWNED[p.tenant]!;
        const foreign = OWNED[TENANTS.find((t) => t !== p.tenant)!]!;
        const installationId = forge ? foreign[pickOther]! : mine[pickOther]!;
        const ok = await this.attempt(() => this.service.completeInstall({ tenantId: p.tenant, bindingId: SESSION[p.tenant as "t-0"], installationId, code: `code-${p.tenant}`, state: p.installState! }));
        if (ok) {
          this.spent.push({ state: p.installState, purpose: "install" });
          if (forge) this.problems.push(`a forged installation id ${installationId} (another tenant's) was accepted for ${p.tenant}`);
        }
      }),
      action("replay", { which: Gen.int(0, 20), tenant: Gen.choice(TENANTS), session: Gen.choice(["sess-0", "sess-1"]) }, async ({ which, tenant, session }) => {
        const used = this.spent[which % Math.max(this.spent.length, 1)];
        if (!used) return;
        const ok = await this.attempt(() =>
          used.purpose === "manifest"
            ? this.service.completeManifest({ tenantId: tenant, bindingId: session, code: "c", state: used.state })
            : this.service.completeInstall({ tenantId: tenant, bindingId: session, installationId: OWNED[tenant]![0]!, code: `code-${tenant}`, state: used.state }),
        );
        if (ok) this.problems.push(`state ${used.state} (${used.purpose}) was accepted a second time (tenant ${tenant}, session ${session})`);
      }),
      action("crossSessionState", { i: Gen.int(0, 5) }, async ({ i }) => {
        const p = this.pick(i);
        if (!p?.installState) return;
        const other = TENANTS.find((t) => t !== p.tenant)!;
        // another tenant's admin (own session) presents this tenant's state: must be refused, and must not burn the state
        const ok = await this.attempt(() => this.service.completeInstall({ tenantId: other, bindingId: SESSION[other], installationId: OWNED[other]![0]!, code: `code-${other}`, state: p.installState! }));
        if (ok) this.problems.push(`a state minted for ${p.tenant} was accepted for ${other}`);
      }),
      action("disconnect", { tenant: Gen.choice(TENANTS), i: Gen.int(0, 5) }, async ({ tenant, i }) => {
        const mine = await this.store.list(tenant);
        const target = mine[i % Math.max(mine.length, 1)];
        if (!target) return;
        const before = new Map<string, string>();
        for (const t of TENANTS) for (const c of await this.store.list(t)) if (c.id !== target.id) before.set(c.id, JSON.stringify([c, await this.store.getSealedPrivateKey(t, c.id)]));
        await this.service.disconnect(tenant, target.id);
        for (const t of TENANTS) {
          for (const c of await this.store.list(t)) if (c.id !== target.id && before.get(c.id) !== JSON.stringify([c, await this.store.getSealedPrivateKey(t, c.id)])) this.problems.push(`disconnecting ${target.accountLogin} changed ${c.accountLogin}`);
        }
        if (await this.store.get(tenant, target.id)) this.problems.push("a disconnected connection is still there");
        if (await this.store.getSealedPrivateKey(tenant, target.id)) this.problems.push("a disconnected connection kept its sealed key");
      }),
    ];
  }

  async check(c: C) {
    const seen = new Map<number, string>();
    for (const t of TENANTS) {
      for (const conn of await this.store.list(t)) {
        if (conn.installationId === undefined) continue;
        c.verify(OWNED[t]!.includes(conn.installationId), `installation ${conn.installationId} is bound to ${t}, which does not own it`);
        c.verify(!seen.has(conn.installationId), `installation ${conn.installationId} is bound twice (${seen.get(conn.installationId)} and ${t}/${conn.accountLogin})`);
        seen.set(conn.installationId, `${t}/${conn.accountLogin}`);
      }
    }
    c.verify(this.problems.length === 0, this.problems.join("; "));
  }
}

lawTest(() => new InstallationBindingLaw());
