// The lint's catalog query against real Postgres, in its own database so no
// other suite's tables are counted.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const DATABASE = `knowhow_test_lint_${randomBytes(6).toString("hex")}`;

async function sql(database: string, statement: string): Promise<void> {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    database,
  });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

describe("lint:schema (real Postgres)", () => {
  beforeAll(async () => {
    await sql(process.env.POSTGRES_DB!, `CREATE DATABASE ${DATABASE}`);
    await sql(
      DATABASE,
      `CREATE TABLE good (tenant_id uuid);
       ALTER TABLE good ENABLE ROW LEVEL SECURITY; ALTER TABLE good FORCE ROW LEVEL SECURITY;
       CREATE TABLE forced_only (tenant_id uuid);
       ALTER TABLE forced_only FORCE ROW LEVEL SECURITY;
       CREATE TABLE partitioned (tenant_id uuid) PARTITION BY LIST (tenant_id);`,
    );
  });

  afterAll(async () => {
    await sql(process.env.POSTGRES_DB!, `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  });

  it("flags FORCE without ENABLE and an unprotected partitioned table, and counts every tenant table", async () => {
    const run = promisify(execFile)(`${ROOT}node_modules/.bin/tsx`, ["apps/server/src/tooling/lint-schema-rls.ts"], {
      cwd: ROOT,
      env: { ...process.env, POSTGRES_DB: DATABASE },
    });

    await expect(run).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/2 of 3 table\(s\)[\s\S]*public\.forced_only[\s\S]*public\.partitioned/),
    });
  });
});
