// Unit coverage for PgNoteCorpusReader (rule-testing rule 1): fake pool. RLS and paging stability are in the integration test.
import { describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { MalformedDocumentCatalogCursorError } from "./pg-document-catalog.js";
import { LIST_NOTE_CORPUS_SQL, PgNoteCorpusReader } from "./pg-note-corpus-reader.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const resolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };

function make(rows: unknown[]) {
  const calls: { sql: string; params?: unknown[] }[] = [];
  const client: PgPoolClient = {
    query: async (sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows } as never;
    },
    release: () => {},
  };
  const pool: PgPool = { connect: async () => client };
  const queries = () => calls.filter((c) => c.sql === LIST_NOTE_CORPUS_SQL);
  return { reader: new PgNoteCorpusReader({ default: pool }, resolver), calls, queries };
}

const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-0000-0000-00000000000${n}`,
  source_id: `u/k${n}`,
  title: `t${n}`,
  content: `body ${n}`,
  visibility: "private",
  owner_subject: "user:u",
  expires_at: null,
  updated_at: `2026-12-23 10:00:0${n}.123456+00`,
  ...over,
});

describe("PgNoteCorpusReader", () => {
  it("names no viewer predicate and returns expired rows (the job drops them as expired evidence)", () => {
    expect(LIST_NOTE_CORPUS_SQL).not.toMatch(/visibility\s*=|owner_subject\s*=|COALESCE/i);
    expect(LIST_NOTE_CORPUS_SQL).not.toMatch(/expires_at\s*>/);
  });

  it("maps rows, keeps the stored owner and body, and omits expiresAt when null", async () => {
    const { reader } = make([row(1), row(2, { expires_at: "2027-01-01 00:00:00+00", visibility: "org", owner_subject: null })]);
    const page = await reader.listCorpus(TENANT, "agent-notes", { limit: 5 });
    expect(page.nextCursor).toBeUndefined();
    expect(page.items[0]).toEqual({ sourceId: "u/k1", title: "t1", content: "body 1", visibility: "private", ownerSubject: "user:u", updatedAt: "2026-12-23T10:00:01.123Z" });
    expect(page.items[1]).toMatchObject({ visibility: "org", ownerSubject: null, expiresAt: "2027-01-01T00:00:00.000Z" });
  });

  it("overfetches by one, trims, and the minted cursor resumes after the last row", async () => {
    const { reader, queries } = make([row(1), row(2), row(3)]);
    const page = await reader.listCorpus(TENANT, "agent-notes", { limit: 2 });
    expect(page.items.map((i) => i.sourceId)).toEqual(["u/k1", "u/k2"]);
    expect(queries().at(-1)!.params![4]).toBe(3);
    await reader.listCorpus(TENANT, "agent-notes", { limit: 2, cursor: page.nextCursor });
    const second = queries().at(-1)!.params!;
    expect(second.slice(0, 4)).toEqual([TENANT, "agent-notes", "2026-12-23 10:00:02.123456+00", row(2).id]);
  });

  it("listBeliefs reads source agent-beliefs", async () => {
    const { reader, queries } = make([]);
    await reader.listBeliefs(TENANT, { limit: 1 });
    expect(queries().at(-1)!.params![1]).toBe("agent-beliefs");
  });

  it("rejects a malformed cursor before touching the database", async () => {
    const { reader, queries } = make([]);
    await expect(reader.listCorpus(TENANT, "agent-notes", { limit: 2, cursor: "nope" })).rejects.toBeInstanceOf(MalformedDocumentCatalogCursorError);
    expect(queries()).toHaveLength(0);
  });
});
