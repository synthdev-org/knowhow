// Shared wiring for the SSO laws (NOT a law file): the REAL accounts use cases over the REAL Postgres
// adapters, inside the lexlegis outer transaction. Faked ports: clock, password hasher, client-secret
// cipher, and (except where a law passes its own) the OidcClient, i.e. the IdP (rule-testing rule 4).
import { randomUUID } from "node:crypto";

import type { Tx } from "@quodlex/lexlegis/pg";

import { CompleteOidcLogin } from "../../packages/accounts/src/app/complete-oidc-login.ts";
import { ConfigureOidc } from "../../packages/accounts/src/app/configure-oidc.ts";
import { DisableOidc } from "../../packages/accounts/src/app/disable-oidc.ts";
import { Login } from "../../packages/accounts/src/app/login.ts";
import { StartOidcLogin } from "../../packages/accounts/src/app/start-oidc-login.ts";
import { UpdateOidcConfig } from "../../packages/accounts/src/app/update-oidc-config.ts";
import { CryptoSecureTokenGenerator } from "../../packages/accounts/src/adapters/crypto/crypto-secure-token-generator.ts";
import { PgOidcConfigRepository } from "../../packages/accounts/src/adapters/postgres/pg-oidc-config-repository.ts";
import { PgOidcIdentityRepository } from "../../packages/accounts/src/adapters/postgres/pg-oidc-identity-repository.ts";
import { PgOidcLoginAttemptRepository } from "../../packages/accounts/src/adapters/postgres/pg-oidc-login-attempt-repository.ts";
import { PgSessionStore } from "../../packages/accounts/src/adapters/postgres/pg-session-store.ts";
import { PgUserRepository } from "../../packages/accounts/src/adapters/postgres/pg-user-repository.ts";
import { OidcAuthenticationMethod } from "../../packages/accounts/src/domain/oidc-authentication-method.ts";
import type { OidcClient, VerifiedIdToken } from "../../packages/accounts/src/domain/oidc-client.ts";
import { ensureSchemas, insertTenant, openTx } from "./db-support.ts";

export const REDIRECT_URI = "https://knowhow.example.test/api/accounts/sso/callback";
export const ATTEMPT_TTL_MS = 600_001;

/**
 * An IdP whose codes are bound to the issuer and client id they were minted for, like a real one:
 * `codeFor(startUrl, token)` mints a code, `exchangeCode` rejects it under any other configuration.
 */
export class FakeIdp {
  private readonly codes = new Map<string, { issuer: string; clientId: string; token: VerifiedIdToken }>();
  /** Runs while a callback / an admin save is waiting on the IdP. */
  duringExchange?: () => Promise<void>;
  duringDiscovery?: () => Promise<void>;

  codeFor(startUrl: string, token: VerifiedIdToken): string {
    const url = new URL(startUrl);
    const code = randomUUID();
    this.codes.set(code, { issuer: url.searchParams.get("iss")!, clientId: url.searchParams.get("client_id")!, token });
    return code;
  }

  readonly client: OidcClient = {
    discover: async (issuer) => {
      const hook = this.duringDiscovery;
      this.duringDiscovery = undefined;
      await hook?.();
      return { ok: true, document: { issuer, authorizationEndpoint: `${issuer}/authorize?iss=${encodeURIComponent(issuer)}`, tokenEndpoint: `${issuer}/token`, jwksUri: `${issuer}/jwks` } };
    },
    buildAuthorizeUrl: (input) => `${input.authorizationEndpoint}&client_id=${encodeURIComponent(input.clientId)}&state=${input.state}&nonce=${input.nonce}`,
    exchangeCode: async (input) => {
      const hook = this.duringExchange;
      this.duringExchange = undefined;
      await hook?.();
      const minted = this.codes.get(input.authorizationCode);
      if (!minted || minted.issuer !== input.issuer || minted.clientId !== input.clientId) return { ok: false, reason: "invalid_grant" };
      return { ok: true, idToken: minted.token };
    },
  };
}

export async function openSso(oidcClient: OidcClient) {
  const tx: Tx = await openTx();
  const pool = tx.pool as any;
  await ensureSchemas(pool);
  const clock = { at: Date.parse("2026-12-16T00:00:00.000Z"), now: () => new Date(clock.at) };
  const users = new PgUserRepository(pool, pool);
  const sessionStore = new PgSessionStore(pool, pool);
  const configs = new PgOidcConfigRepository(pool, pool);
  const identities = new PgOidcIdentityRepository(pool, pool);
  const attempts = new PgOidcLoginAttemptRepository(pool, pool);
  const secureTokenGenerator = new CryptoSecureTokenGenerator();
  // Like the real cipher, the same secret encrypts differently every time.
  const clientSecretCipher = { encrypt: (s: string) => Buffer.from(`${randomUUID()}${s}`), decrypt: (b: Buffer) => b.toString().slice(36) };
  const passwordHasher = { hash: async (p: string) => `h:${p}`, verify: async (p: string, h: string) => h === `h:${p}` };
  const common = { secureTokenGenerator, clock, sessionTtlMs: 3_600_000 };

  return {
    tx,
    pool,
    clock,
    users,
    sessionStore,
    configs,
    configure: new ConfigureOidc({ oidcConfigRepository: configs, oidcClient, clientSecretCipher }),
    update: new UpdateOidcConfig({ oidcConfigRepository: configs, oidcClient, clientSecretCipher }),
    disable: new DisableOidc({ oidcConfigRepository: configs }),
    login: new Login({ ...common, userRepository: users, passwordHasher, sessionStore, oidcConfigRepository: configs }),
    start: new StartOidcLogin({ oidcClient, oidcLoginAttemptRepository: attempts, secureTokenGenerator, clock, loginAttemptTtlMs: ATTEMPT_TTL_MS, redirectUri: REDIRECT_URI }),
    complete: new CompleteOidcLogin({
      ...common,
      oidcLoginAttemptRepository: attempts,
      oidcConfigRepository: configs,
      sessionStore,
      oidcAuthenticationMethod: new OidcAuthenticationMethod({ oidcConfigRepository: configs, clientSecretCipher, oidcClient, oidcIdentityRepository: identities, userRepository: users }),
    }),
    async tenant(label: string): Promise<string> {
      const id = randomUUID();
      await insertTenant(pool, id, label);
      return id;
    },
  };
}

export type Sso = Awaited<ReturnType<typeof openSso>>;

/** The sso/provision paths log an audit line per link; thousands of them drown the law report. */
export function muteSsoAuditLog(): () => void {
  const { info, warn } = console;
  console.info = () => {};
  console.warn = () => {};
  return () => {
    console.info = info;
    console.warn = warn;
  };
}
