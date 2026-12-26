// lexlegis law: sealed-secret confidentiality in accounts/app (spec-webhook-connector.md "Auth"). The REAL
// IssueWebhookToken / ListWebhookTokens run over small in-memory ports (the webhook-token issuer/lister). The identity
// port stores only a hash of a token and lists summaries. Every webhook token ever issued is remembered; after each step
// the serialised result of every read (list), every thrown error and every captured log line must hold none of them.
// The only legitimate appearance is a webhook token in its own one-time issue response.
// Limit: GitHub/credentialed-source secrets are covered by github-token-confidentiality and projects-credentialed-
// confidentiality; HTTP serialisation and the Pg adapters are not run here.
import { createHash } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import type { IssuedWebhookToken, WebhookTokenSummary } from "@knowhow/identity";

import { IssueWebhookToken } from "../packages/accounts/src/app/issue-webhook-token.ts";
import { ListWebhookTokens } from "../packages/accounts/src/app/list-webhook-tokens.ts";

const T = "t-0";
const tokenOf = (n: number) => `whk_LAWTOKEN${String(n).padStart(4, "0")}${"t".repeat(24)}`;

class SealedSecretConfidentialityLaw extends Law {
  logs: string[] = [];
  tokens: string[] = [];
  hashes = new Map<string, WebhookTokenSummary>(); // sha256(token) -> summary: all the issuer port stores
  seen: string[] = [];
  n = 0;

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
    this.logs = [];
    this.tokens = [];
    this.hashes = new Map();
    this.seen = [];
    this.n = 0;
  }
  override runs() { return 60; }
  override maxActions() { return 14; }

  private note(e: unknown) { this.logs.push(e instanceof Error ? `${e.name}: ${e.message}` : String(e)); }
  private see(v: unknown) { this.seen.push(JSON.stringify(v)); }

  actions() {
    return [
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
    const list = await new ListWebhookTokens({ webhookTokenLister: this.webhookTokenLister }).execute({ actingRole: "admin", tenantId: T });
    const texts = [...this.seen, ...this.logs, JSON.stringify(list)];
    for (const token of this.tokens) {
      for (const text of texts) c.verify(!text.includes(token), `a webhook token appears in a read, error or log: ${text.slice(0, 80)}`);
    }
  }
}

lawTest(() => new SealedSecretConfidentialityLaw());
