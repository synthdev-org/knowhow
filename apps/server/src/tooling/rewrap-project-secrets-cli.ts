// Operator tool (plan-project-onboarding.md Phase 7A "RewrapSecrets"): re-seals every stored project credential (GitHub App
// keys, client secrets, pasted tokens) under the CURRENT PROJECTS_CREDENTIAL_ENCRYPTION_KEY, after a rotation. Put the old key
// in PROJECTS_CREDENTIAL_PREVIOUS_KEYS and the new one in PROJECTS_CREDENTIAL_ENCRYPTION_KEY, run this, then drop the old key.
// The same job moves secrets into a vault later (a vault `SecretProtector` as `to`). Idempotent and safe to interrupt: each row
// is replaced only if it still holds what was read, and a row that cannot be opened is left as it was and counted.
//
// Standalone script (not part of any module's barrel, not wired into any composition root), run with `tsx`. Uses the default
// pool only (the server's own pool map holds no other, `buildTenantPoolMap`): a tenant that resolves to a dedicated `db_target`,
// or that is suspended/offboarding, is NOT rewrapped. Each is counted as `skippedTenants` and the exit code is 3, so a rotation is
// never mistaken for complete while an old key is still the only one that opens some tenant's secrets (keep it in
// PROJECTS_CREDENTIAL_PREVIOUS_KEYS until a run exits 0). It prints counts, never a secret. Needs POSTGRES_* (or TENANCY default URL) env like the other tooling scripts.

import { Pool, type PoolConfig } from "pg";

import { PgSealedSecretStore, PgGithubConnectionStore, RewrapSecrets, AesGcmSecretProtector, type TenantPoolMap } from "@knowhow/projects";
import { PgTenantLister, PgTenantResolver } from "@knowhow/tenancy";

import { loadCredentialKeys } from "../config/projects-credentials.config.js";

function poolConfig(): PoolConfig {
  const url = process.env.TENANCY_DEFAULT_DB_URL ?? process.env.DATABASE_URL;
  if (url) return { connectionString: url };
  return { host: process.env.POSTGRES_HOST, port: Number(process.env.POSTGRES_PORT ?? 5432), database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD };
}

async function isDefaultPoolTenant(resolver: PgTenantResolver, id: string): Promise<boolean> {
  const resolution = await resolver.resolve(id);
  return resolution.ok && resolution.dbTarget === null;
}

function exitCode(failed: number, skippedTenants: number): number {
  if (failed > 0) return 2;
  return skippedTenants > 0 ? 3 : 0;
}

async function main(): Promise<number> {
  const config = loadCredentialKeys(process.env, "rewrap-project-secrets");
  const pool = new Pool(poolConfig());
  try {
    const protector = new AesGcmSecretProtector({ currentKey: config.credentialKey, previousKeys: config.previousKeys });
    const tenants = await new PgTenantLister(pool).listCreatedBefore(new Date(Date.now() + 86_400_000));
    const pools = { default: pool } as unknown as TenantPoolMap;
    const store = new PgGithubConnectionStore({ pools, tenantResolver: new PgTenantResolver(pool) });
    const resolver = new PgTenantResolver(pool);
    const reachable: string[] = [];
    for (const t of tenants) {
      if (await isDefaultPoolTenant(resolver, t.id)) reachable.push(t.id);
    }
    const skippedTenants = tenants.length - reachable.length;
    const result = await new RewrapSecrets({ store: new PgSealedSecretStore(store), from: protector, to: protector }).execute(reachable);
    console.log("rewrap-project-secrets:", JSON.stringify({ tenants: tenants.length, skippedTenants, ...result }));
    return exitCode(result.failed, skippedTenants);
  } finally {
    await pool.end();
  }
}

main().then((code) => process.exit(code), (error) => {
  console.error("rewrap-project-secrets failed:", error instanceof Error ? error.message : "error");
  process.exit(1);
});
