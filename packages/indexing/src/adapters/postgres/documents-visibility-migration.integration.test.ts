// Migration 0027's one integration test (plan-agent-memory.md P1-06; rule-testing.md rule 7 - real Postgres).
// Applies 0001..0026, seeds notes (parseable and not) and a non-note, applies 0027, asserts the backfill, and
// re-applies it to prove idempotence. Dedicated test database only (tools/assert-safe-test-postgres.ts).
// Requires: docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
const ALL = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
const TARGET = "0027_documents_visibility.sql";
const BEFORE = ALL.filter((f) => f < TARGET);

const client = new Client({
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
});

const DROP = "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;";
const tenant = randomUUID();
const member = randomUUID();
const notices: string[] = [];

async function applyTarget(): Promise<void> {
  await client.query(readFileSync(path.join(DIR, TARGET), "utf-8"));
}

describe("indexing/adapters/postgres - migration 0027 documents visibility", () => {
  beforeAll(async () => {
    await client.connect();
    client.on("notice", (n) => notices.push(`${n.severity}: ${n.message}`));
    await client.query("CREATE EXTENSION IF NOT EXISTS vector;");
    await client.query(DROP);
    for (const f of BEFORE) await client.query(readFileSync(path.join(DIR, f), "utf-8"));
    await client.query(
      `INSERT INTO documents (tenant_id, source, source_id, content) VALUES
         ($1, 'agent-notes', $2, 'a'), ($1, 'agent-notes', 'agent-notes:not-a-uuid/k', 'b'), ($1, 'confluence', 'agent-notes:${member}/x', 'c')`,
      [tenant, `agent-notes:${member}/k`],
    );
    await applyTarget();
  });

  afterAll(async () => {
    await client.query(DROP);
    await client.end();
  });

  const rows = async () =>
    (await client.query<{ source: string; visibility: string; owner_subject: string | null }>(
      "SELECT source, visibility, owner_subject FROM documents WHERE tenant_id = $1 ORDER BY content", [tenant])).rows;

  it("backfills the parseable note's owner, leaves the unparseable note and the non-note ownerless, all org", async () => {
    expect(await rows()).toEqual([
      { source: "agent-notes", visibility: "org", owner_subject: `user:${member}` },
      { source: "agent-notes", visibility: "org", owner_subject: null },
      { source: "confluence", visibility: "org", owner_subject: null },
    ]);
  });

  it("logs the counts and warns because one note id was unparseable", () => {
    expect(notices).toContainEqual(expect.stringMatching(/^WARNING: notes_backfilled=1 owner_unparseable_count=1 duration_ms=\d+$/));
  });

  it("rejects a private row without an owner and an unknown visibility", async () => {
    const ins = (v: string, o: string | null) =>
      client.query("INSERT INTO documents (tenant_id, source, source_id, content, visibility, owner_subject) VALUES ($1,'s',$2,'x',$3,$4)", [tenant, randomUUID(), v, o]);
    await expect(ins("private", null)).rejects.toThrow();
    await expect(ins("team", "user:x")).rejects.toThrow();
    await expect(ins("private", "user:x")).resolves.toBeDefined();
  });

  it("is idempotent: re-applying changes nothing and backfills zero rows", async () => {
    const before = await rows();
    notices.length = 0;
    await applyTarget();
    expect(await rows()).toEqual(before);
    expect(notices).toContainEqual(expect.stringMatching(/notes_backfilled=0 owner_unparseable_count=1/));
  });
});
