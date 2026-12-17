// lexlegis law (stateful property test), DATABASE-BACKED: what an SSO callback needs before it gets a
// session (plan-fix-tenant-sso.md Phase 2), over the REAL StartOidcLogin / CompleteOidcLogin, the REAL
// PgOidcLoginAttemptRepository and the REAL HttpOidcClient against the local mock IdP (real RS256 ID
// tokens, so the nonce check under test is the shipped one).
//
// Model: a list of attempts {state, cookie secret, nonce, expiry, used}. Properties:
//  - a callback succeeds exactly when its attempt exists, is unused and unexpired, the cookie is that
//    attempt's and the ID token carries that attempt's nonce;
//  - a wrong or missing cookie does not use the attempt up; the right cookie does, whatever the nonce;
//  - Postgres holds exactly one session per successful callback.
// LIMIT: sequential only; clock steps are even and the TTL odd, so "now == expiry" is never probed.
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { it } from "vitest";

import { HttpOidcClient } from "../../packages/accounts/src/adapters/http/oidc-client-http.ts";
import { generateProviderKeys, signTokenWithRawClaims, startMockOidcProvider } from "../../packages/oidc-test-fixtures/src/index.ts";
import { testDatabaseGate } from "./db-support.ts";
import { ATTEMPT_TTL_MS, muteSsoAuditLog, openSso, REDIRECT_URI, type Sso } from "./sso-support.ts";

interface Attempt { state: string; secret: string; nonce: string; expiresAt: number; used: boolean }

const CLIENT_ID = "law-client";
type Source = "own" | "other" | "wrong" | "missing";
const SOURCE: Source[] = ["own", "own", "own", "other", "wrong", "missing"];

class SsoCallbackAttemptLaw extends Law {
  s!: Sso;
  idp?: { url: string; close: () => Promise<void> };
  unmute?: () => void;
  tokenNonce: string | undefined;
  attempts: Attempt[] = [];
  tenantId = "";
  sessions = 0;
  problems: string[] = [];

  override async beforeRun() {
    this.unmute = muteSsoAuditLog();
    const tag = randomUUID();
    const keys = await generateProviderKeys("law-key");
    this.idp = await startMockOidcProvider({
      jwksKeys: () => [keys.publicJwk],
      tokenResponse: async (issuer) => ({
        status: 200,
        body: { id_token: await signTokenWithRawClaims(keys, issuer, { aud: CLIENT_ID, sub: "sub", email: `jo@co-${tag}.test`, email_verified: true, nonce: this.tokenNonce }) },
      }),
    });
    this.s = await openSso(new HttpOidcClient({ isAllowedIssuerHost: async () => true, timeoutMs: 5000 }));
    this.tenantId = await this.s.tenant("callback");
    await this.s.configure.execute({ actingRole: "admin", tenantId: this.tenantId, issuer: this.idp.url, clientId: CLIENT_ID, clientSecret: "x", allowedEmailDomain: `co-${tag}.test` });
    this.attempts = [];
    this.sessions = 0;
    this.problems = [];
  }

  override async afterRun() {
    await this.s?.tx.rollback();
    await this.idp?.close();
    this.unmute?.();
  }

  override runs() { return 30; }
  override maxActions() { return 14; }

  given() {}

  actions() {
    return [
      action("start", {}, async () => {
        const started = await this.s.start.execute({ tenantId: this.tenantId, issuer: this.idp!.url, clientId: CLIENT_ID });
        const params = new URL(started.startUrl).searchParams;
        this.attempts.push({ state: params.get("state")!, nonce: params.get("nonce")!, secret: started.browserBinding.secret, expiresAt: this.s.clock.at + ATTEMPT_TTL_MS, used: false });
      }),
      action(
        "callback",
        { a: Gen.int(0, 9), other: Gen.int(0, 9), cookie: Gen.choice(SOURCE), nonce: Gen.choice(SOURCE), knownState: Gen.choice([true, true, true, true, false]) },
        async ({ a, other, cookie, nonce, knownState }) => {
          const attempt = this.attempts[a % this.attempts.length]!;
          const another = this.attempts[other % this.attempts.length]!;
          const from = (source: Source, pick: (x: Attempt) => string) =>
            source === "own" ? pick(attempt) : source === "other" ? pick(another) : source === "wrong" ? "forged" : undefined;
          const binding = from(cookie, (x) => x.secret);
          this.tokenNonce = from(nonce, (x) => x.nonce);

          const usable = knownState && !attempt.used && this.s.clock.at <= attempt.expiresAt && binding === attempt.secret;
          const expected = usable && this.tokenNonce === attempt.nonce;
          const res = await this.s.complete.execute({ state: knownState ? attempt.state : "unknown-state", authorizationCode: "code", browserBinding: binding, redirectUri: REDIRECT_URI });
          if (res.ok !== expected) {
            this.problems.push(`callback(cookie=${cookie}, nonce=${nonce}, used=${attempt.used}, expired=${this.s.clock.at > attempt.expiresAt}): ok=${res.ok}, expected ${expected}`);
          }
          if (usable) attempt.used = true;
          if (res.ok) this.sessions++;
        },
      ).when(() => this.attempts.length > 0),
      action("advance", { ms: Gen.int(0, 250_000) }, ({ ms }) => {
        this.s.clock.at += ms * 2;
      }),
    ];
  }

  async check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
    const { rows } = await this.s.pool.query("SELECT count(*)::int AS n FROM accounts.session WHERE tenant_id = $1", [this.tenantId]);
    c.verify(rows[0].n === this.sessions, `${rows[0].n} sessions in Postgres, ${this.sessions} successful callbacks`);
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new SsoCallbackAttemptLaw());
} else {
  it.skip(`sso_callback_attempt law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
