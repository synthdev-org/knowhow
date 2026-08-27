// Phase 0 integration smoke test (docs/plans/plan-phase-0.md D4/D9).
//
// Real dependency only, per docs/rules/rule-testing.md rule 7: this connects
// to the actual compose Postgres container (docker/postgres.Dockerfile) —
// never a mock — and asserts both the pgvector ("vector") and Apache AGE
// ("age") extensions are present. This is the one Phase 0 integration test;
// it proves the D4 infra + CI wiring before any adapter needs it.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d postgres
// Connection info comes from POSTGRES_HOST/POSTGRES_PORT/POSTGRES_DB/
// POSTGRES_USER/POSTGRES_PASSWORD env vars (POSTGRES_HOST/PORT default to
// localhost/5432 for local dev; CI sets all five explicitly).

import { describe, expect, it } from "vitest";
import { Client } from "pg";

describe("compose Postgres: pgvector + Apache AGE extensions", () => {
  it("connects and reports both vector and age installed", async () => {
    const client = new Client({
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
    });

    await client.connect();
    try {
      const result = await client.query<{ extname: string }>(
        "SELECT extname FROM pg_extension WHERE extname IN ('vector', 'age') ORDER BY extname",
      );

      const installed = result.rows.map((row) => row.extname);
      expect(installed).toEqual(["age", "vector"]);
    } finally {
      await client.end();
    }
  });
});
