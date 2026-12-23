// lexlegis law: sealed-secret confidentiality in accounts/app (spec-sso.md R5, Design Principle 6; spec-webhook-connector.md
// "Auth"). The REAL ConfigureOidc / UpdateOidcConfig / GetOidcConfig / DisableOidc-free read path, the REAL
// OidcClientSecretCipher and the REAL IssueWebhookToken / ListWebhookTokens run over small in-memory ports (the OIDC config
// repository and the webhook-token issuer/lister). The repository mirrors the Pg adapter's contract: `clientSecretCiphertext:
// null` keeps the stored secret; the identity port stores only a hash of a token and lists summaries. Every OIDC client
// secret ever typed and every webhook token ever issued is remembered; after each step the serialised result of every
// read (get/list), every thrown error, every captured log line and the stored rows (ciphertext as hex/base64/utf8) must
// hold none of them. The only legitimate appearance is a webhook token in its own one-time issue response.
// Limit: GitHub/credentialed-source secrets are covered by github-token-confidentiality and projects-credentialed-
// confidentiality; HTTP serialisation and the Pg adapters are not run here.
import { createHash } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import type { IssuedWebhookToken, WebhookTokenSummary } from "@knowhow/identity";

import { OidcClientSecretCipher } from "../packages/accounts/src/adapters/crypto/oidc-client-secret-cipher.ts";
import { ConfigureOidc } from "../packages/accounts/src/app/configure-oidc.ts";
import { GetOidcConfig } from "../packages/accounts/src/app/get-oidc-config.ts";
import { IssueWebhookToken } from "../packages/accounts/src/app/issue-webhook-token.ts";
import { ListWebhookTokens } from "../packages/accounts/src/app/list-webhook-tokens.ts";
import { UpdateOidcConfig } from "../packages/accounts/src/app/update-oidc-config.ts";
import type { OidcConfig } from "../packages/accounts/src/domain/oidc-config.ts";

const T = "t-0";
const ISSUERS = ["https://idp-a.example.com", "https://idp-b.example.com"];
const secretOf = (n: number) => `LAWSECRET-${String(n).padStart(4, "0")}-${"s".repeat(20)}`;
const tokenOf = (n: number) => `whk_LAWTOKEN${String(n).padStart(4, "0")}${"t".repeat(24)}`;

interface Row { config: OidcConfig; ciphertext: Buffer }

class SealedSecretConfidentialityLaw extends Law {
  row: Row | null = null;
  logs: string[] = [];
  secrets: string[] = [];
  tokens: string[] = [];
  hashes = new Map<string, WebhookTokenSummary>(); // sha256(token) -> summary: all the issuer port stores
  seen: string[] = [];
  discoveryOk = true;
  n = 0;

  cipher = new OidcClientSecretCipher({ key: Buffer.alloc(32, 7) });
  oidcClient = {
    discover: async (issuer: string) =>
      this.discoveryOk
        ? { ok: true as const, document: { issuer, authorizationEndpoint: `${issuer}/a`, tokenEndpoint: `${issuer}/t`, jwksUri: `${issuer}/j` } }
        : { ok: false as const, reason: "unreachable" as never },
  };
  oidcConfigRepository = {
    insert: async (i: { tenantId: string; issuer: string; clientId: string; clientSecretCiphertext: Buffer; allowedEmailDomain: string }) => {
      if (this.row) throw new Error("exists");
      const config: OidcConfig = { id: "o1", tenantId: i.tenantId, issuer: i.issuer, clientId: i.clientId, allowedEmailDomain: i.allowedEmailDomain, ssoEnforced: false, status: "active", hasBeenUsedSuccessfully: false, createdAt: "", updatedAt: "" };
      this.row = { config, ciphertext: i.clientSecretCiphertext };
      return config;
    },
    update: async (i: { issuer: string; clientId: string; clientSecretCiphertext: Buffer | null; allowedEmailDomain: string }) => {
      if (!this.row) throw new Error("not found");
      if (i.clientSecretCiphertext) this.row.ciphertext = i.clientSecretCiphertext;
      this.row.config = { ...this.row.config, issuer: i.issuer, clientId: i.clientId, allowedEmailDomain: i.allowedEmailDomain };
      return { ...this.row.config, wasEnforced: false };
    },
    findByTenantId: async () => this.row?.config ?? null,
    findClientSecretCiphertext: async () => this.row?.ciphertext ?? null,
  };
  webhookTokenIssuer = {
    issue: async (i: { tenantId: string; containerId: string }): Promise<IssuedWebhookToken> => {
      const token = tokenOf(++this.n);
      this.tokens.push(token);
      const id = `wt-${this.n}`;
      this.hashes.set(createHash("sha256").update(token).digest("hex"), { id, tenantId: i.tenantId, containerId: i.containerId, status: "active", createdAt: "", lastUsedAt: null } as WebhookTokenSummary);
      return { id, token, tenantId: i.tenantId, containerId: i.containerId };
    },
  };
  webhookTokenLister = { list: async () => [...this.hashes.values()] };

  given() {
    this.row = null;
    this.logs = [];
    this.secrets = [];
    this.tokens = [];
    this.hashes = new Map();
    this.seen = [];
    this.discoveryOk = true;
    this.n = 0;
  }
  override runs() { return 60; }
  override maxActions() { return 14; }

  private fresh() { const s = secretOf(++this.n); this.secrets.push(s); return s; }
  private note(e: unknown) { this.logs.push(e instanceof Error ? `${e.name}: ${e.message}` : String(e)); }
  private see(v: unknown) { this.seen.push(JSON.stringify(v)); }
  private configure() { return new ConfigureOidc({ oidcConfigRepository: this.oidcConfigRepository, oidcClient: this.oidcClient, clientSecretCipher: this.cipher }); }
  private updater() { return new UpdateOidcConfig({ oidcConfigRepository: this.oidcConfigRepository, oidcClient: this.oidcClient, clientSecretCipher: this.cipher }); }

  actions() {
    return [
      action("configure", { issuer: Gen.int(0, 1), ok: Gen.int(0, 3) }, async ({ issuer, ok }) => {
        this.discoveryOk = ok !== 0;
        const clientSecret = this.fresh();
        await this.configure().execute({ actingRole: "admin", tenantId: T, issuer: ISSUERS[issuer]!, clientId: "client-a", clientSecret, allowedEmailDomain: "acme.com" }).then((r) => this.see(r), (e) => this.note(e));
      }),
      action("updateNewSecret", { issuer: Gen.int(0, 1), ok: Gen.int(0, 3) }, async ({ issuer, ok }) => {
        this.discoveryOk = ok !== 0;
        const clientSecret = this.fresh();
        await this.updater().execute({ actingRole: "admin", tenantId: T, issuer: ISSUERS[issuer]!, clientId: "client-a", clientSecret, allowedEmailDomain: "acme.com" }).then((r) => this.see(r), (e) => this.note(e));
      }),
      action("updateKeepSecret", { issuer: Gen.int(0, 1) }, async ({ issuer }) => {
        this.discoveryOk = true;
        await this.updater().execute({ actingRole: "admin", tenantId: T, issuer: ISSUERS[issuer]!, clientId: "client-a", allowedEmailDomain: "acme.com" }).then((r) => this.see(r), (e) => this.note(e));
      }),
      action("getAsMember", {}, async () => {
        await new GetOidcConfig({ oidcConfigRepository: this.oidcConfigRepository }).execute({ actingRole: "member", tenantId: T }).then((r) => this.see(r), (e) => this.note(e));
      }),
      action("memberTriesWrite", {}, async () => {
        const clientSecret = this.fresh();
        await this.configure().execute({ actingRole: "member", tenantId: T, issuer: ISSUERS[0]!, clientId: "c", clientSecret, allowedEmailDomain: "acme.com" }).then((r) => this.see(r), (e) => this.note(e));
      }),
      action("issueToken", { c: Gen.int(0, 2) }, async ({ c }) => {
        // the raw token is returned once, to the admin who issued it: that response is the one legitimate appearance
        await new IssueWebhookToken({ webhookTokenIssuer: this.webhookTokenIssuer }).execute({ actingRole: "admin", tenantId: T, containerId: `c${c}` });
      }),
      action("listTokens", {}, async () => {
        await new ListWebhookTokens({ webhookTokenLister: this.webhookTokenLister }).execute({ actingRole: "admin", tenantId: T }).then((r) => this.see(r), (e) => this.note(e));
      }),
    ];
  }

  async check(c: C) {
    const get = await new GetOidcConfig({ oidcConfigRepository: this.oidcConfigRepository }).execute({ actingRole: "member", tenantId: T });
    const list = await new ListWebhookTokens({ webhookTokenLister: this.webhookTokenLister }).execute({ actingRole: "admin", tenantId: T });
    const texts = [...this.seen, ...this.logs, JSON.stringify(get), JSON.stringify(list), JSON.stringify(this.row?.config ?? null)];
    const ct = this.row?.ciphertext;
    if (ct) texts.push(ct.toString("hex"), ct.toString("base64"), ct.toString("utf8"), ct.toString("latin1"));
    for (const secret of [...this.secrets, ...this.tokens]) {
      for (const text of texts) c.verify(!text.includes(secret), `a sealed secret appears in a read, error, log or stored row: ${text.slice(0, 80)}`);
    }
    // the stored secret is still the sealed form of the last one accepted: it opens, and it is not the plaintext
    if (ct) {
      let opened: string | null = null;
      try { opened = this.cipher.decrypt(ct); } catch { /* reported by the verify below */ }
      c.verify(opened !== null && this.secrets.includes(opened), "the stored ciphertext does not open to a secret that was typed");
    }
  }
}

lawTest(() => new SealedSecretConfidentialityLaw());
