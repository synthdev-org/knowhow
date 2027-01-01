// lexlegis law (structural) (spec-shared-memory.md R5/R8, finding 10; LL2): every SQL statement in the indexing Postgres
// READ adapters that selects from documents/chunks/propositions/embeddings composes the one viewer predicate
// (`viewerFilterSql` / `VIEWER_FILTER_SQL`). A statement without it must be on the reviewed allowlist below, each entry
// with its reason, so a new unfiltered read fails here instead of leaking a private note.
// Negative control: a deliberately unfiltered literal is flagged by the same checker. Liveness: the scan must see at
// least one filtered statement in each reader file, so a regex that goes blind fails rather than passes.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { action, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

const DIR = join(import.meta.dirname, "..", "packages/indexing/src/adapters/postgres");
const READERS = ["pg-index-query.ts", "pg-document-catalog.ts", "pg-hit-source-lookup.ts", "pg-note-corpus-reader.ts", "pg-source-coverage-reader.ts"] as const;
// Writer-side readers (class W) take no viewer by design, so the "scan sees a filter" liveness guard does not apply to them.
const WRITER_ONLY: readonly string[] = ["pg-note-corpus-reader.ts"];

// Every other adapter file that reads a protected table must be classified here with a reason (reviewed, 2026-12-27);
// a new file reading them fails the glob check below until it is added to READERS or here.
const NON_READERS: Record<string, string> = {
  "pg-code-container-reader.ts": "code-source container metadata for the conventions generator; never note documents (source = code)",
  "pg-community-store.ts": "enrichment writer/reader, private documents are flagged out (enrichment-guard-pins)",
  "pg-conflict-admin.ts": "admin conflict screen over fact pairs; admin plane, org-only sources",
  "pg-container-indexing-policy-store.ts": "policy bookkeeping, no content returned",
  "pg-container-profile-lookup.ts": "conventions profile pointer, source = conventions only",
  "pg-document-store.ts": "writer side (upsert/delete), no member-facing read",
  "pg-indexing-activity-reader.ts": "admin activity counters, no content",
  "pg-raptor-store.ts": "RAPTOR builder, private documents excluded at the source",
  "pg-reconciliation-source.ts": "background reconciliation over org-only facts",
  "supersession-write.ts": "writer side",
};

const READS_PROTECTED = /\b(FROM|JOIN)\s+(documents|chunks|propositions|embeddings)\b/i;
const HAS_FILTER = /viewerFilterSql|VIEWER_FILTER_SQL/;

// Reviewed exceptions: substring of the statement -> why it cannot expose a private note.
const ALLOWED: Record<string, string> = {
  "AS llm_enrichment": "stamp lookup by already-resolved ids; returns a boolean, never content",
  "'summary'::text AS ref_type": "RAPTOR summaries are built from org documents only (enrichment-guard-pins)",
  "FROM documents\n  WHERE tenant_id": "COUNT_ALL, writer side only (tenant cap, gauge); registry class W",
  "d.expires_at::text AS expires_at\n  FROM documents d": "LIST_EXPIRED_DOCUMENTS, writer side only (expiry sweep, class W): tenant+source scoped, returns id/visibility/expiry and never a body; probed in laws/support/memory-viewer-world.ts",
  "d.group_id, d.updated_at::text AS updated_at\n  FROM documents d": "LIST_GROUP_NOTES, writer side only (group-note hygiene job, class W, plan-memory-groups.md G3): tenant+source scoped, `visibility = 'group'` rows only, returns source id, group id and updated_at and never a body; its only consumer reverts orphans to private; probed through the real job in laws/support/memory-viewer-world.ts `revertGroup`",
  "d.owner_subject, d.expires_at::text AS expires_at, d.updated_at::text": "LIST_NOTE_CORPUS, writer side only (observations job, class W): tenant+source scoped, expired rows excluded, returns private rows with body and stored owner by design; probed in laws/support/memory-viewer-world.ts",
  "MAX(CASE fc.sensitivity": "sensitivity sub-select fragment, composed only inside already filtered statements",
};

/** Violations among the SQL template literals of one source text. */
export function unfilteredStatements(src: string): string[] {
  return (src.match(/`[^`]*`/g) ?? [])
    .filter((lit) => READS_PROTECTED.test(lit) && !HAS_FILTER.test(lit))
    .filter((lit) => !Object.keys(ALLOWED).some((k) => lit.includes(k)))
    .map((lit) => lit.replace(/\s+/g, " ").slice(0, 120));
}

class ViewerFilterSqlScanLaw extends Law {
  given() {}

  override runs() {
    return 1;
  }

  actions() {
    return [action("scan", {}, async () => {})];
  }

  check(c: C) {
    c.verify(unfilteredStatements("const q = `SELECT c.content FROM chunks c WHERE c.tenant_id = $1`").length === 1, "negative control: an unfiltered chunk read was not flagged");
    for (const f of READERS) {
      const src = readFileSync(join(DIR, f), "utf8");
      c.verify(HAS_FILTER.test(src) || WRITER_ONLY.includes(f), `${f}: liveness, no viewer filter found at all`);
      for (const v of unfilteredStatements(src)) c.verify(false, `${f}: statement reads protected tables without the viewer filter: ${v}`);
    }
    // plan-memory-groups.md G2: every viewer filter call carries the group parameter too (no two-argument call can compile or pass here),
    // and a `$n` group set is never combined with IS NULL / COALESCE / IS NOT DISTINCT FROM in the predicate builder.
    for (const f of READERS) for (const m of readFileSync(join(DIR, f), "utf8").matchAll(/viewerFilterSql\(([^)]*)\)/g)) c.verify(m[1]!.split(",").length === 3, `${f}: viewerFilterSql(${m[1]}) lacks the group parameter`);
    const predicate = readFileSync(join(DIR, "viewer-filter.ts"), "utf8");
    c.verify(/group_id = ANY\(\$\{groupsParam\}::uuid\[\]\)/.test(predicate), "viewer-filter.ts lost the bound uuid[] group arm");
    for (const line of predicate.split("\n").filter((l) => /groupsParam|\.group_id|\.visibility/.test(l))) c.verify(!/IS\s+(NOT\s+)?NULL|COALESCE|IS NOT DISTINCT FROM/i.test(line), `viewer-filter.ts: group/visibility line widens on NULL: ${line.trim()}`);
    c.verify(/COUNT_BY_VISIBILITY_SQL/.test(readFileSync(join(DIR, "pg-document-catalog.ts"), "utf8")), "liveness: the writer-side countByVisibility statement moved");
    const found = readdirSync(DIR).filter((f) => /\.ts$/.test(f) && !/\.(test|spec)\.ts$|\.d\.ts$/.test(f) && READS_PROTECTED.test(readFileSync(join(DIR, f), "utf8")));
    for (const f of found) c.verify((READERS as readonly string[]).includes(f) || f in NON_READERS, `${f}: reads a protected table but is neither a viewer-filtered reader nor a reviewed non-reader`);
    for (const f of Object.keys(NON_READERS)) c.verify(found.includes(f), `stale NON_READERS entry: ${f}`);
    // Allowlist liveness: an entry that matches nothing is stale and must be removed.
    const all = READERS.map((f) => readFileSync(join(DIR, f), "utf8")).join("\n");
    for (const k of Object.keys(ALLOWED)) c.verify(all.includes(k), `stale allowlist entry: ${k}`);
  }
}

lawTest(() => new ViewerFilterSqlScanLaw());
