// Shared wiring for the accounts laws (NOT a law file): the REAL accounts use cases over the REAL Postgres
// adapters, inside the lexlegis outer transaction. Faked ports: clock and password hasher (rule-testing rule 4).
import { randomUUID } from "node:crypto";

import type { Tx } from "@quodlex/lexlegis/pg";

import { Login } from "../../packages/accounts/src/app/login.ts";
import { CryptoSecureTokenGenerator } from "../../packages/accounts/src/adapters/crypto/crypto-secure-token-generator.ts";
import { PgSessionStore } from "../../packages/accounts/src/adapters/postgres/pg-session-store.ts";
import { PgUserRepository } from "../../packages/accounts/src/adapters/postgres/pg-user-repository.ts";
import { ensureSchemas, insertTenant, openTx } from "./db-support.ts";

export async function openAccounts() {
  const tx: Tx = await openTx();
  const pool = tx.pool as any;
  await ensureSchemas(pool);
  const clock = { at: Date.parse("2026-12-16T00:00:00.000Z"), now: () => new Date(clock.at) };
  const users = new PgUserRepository(pool, pool);
  const sessionStore = new PgSessionStore(pool, pool);
  const secureTokenGenerator = new CryptoSecureTokenGenerator();
  const passwordHasher = { hash: async (p: string) => `h:${p}`, verify: async (p: string, h: string) => h === `h:${p}` };

  return {
    tx,
    pool,
    clock,
    users,
    sessionStore,
    login: new Login({ secureTokenGenerator, clock, sessionTtlMs: 3_600_000, userRepository: users, passwordHasher, sessionStore }),
    async tenant(label: string): Promise<string> {
      const id = randomUUID();
      await insertTenant(pool, id, label);
      return id;
    },
  };
}

export type Accounts = Awaited<ReturnType<typeof openAccounts>>;

/** Member-removal and similar paths log an audit line; thousands of them drown the law report. */
export function muteAuditLog(): () => void {
  const { info, warn } = console;
  console.info = () => {};
  console.warn = () => {};
  return () => {
    console.info = info;
    console.warn = warn;
  };
}
