// lexlegis law (plan-agent-memory.md Phase 3, LL3-6 literal-prefix delete of pending upserts and catalog author prefix):
//  - IngestSourcedPushEvent.dropUpsertsForPrefix reaches the store only for the registered notes source on its reserved container,
//    and then passes tenant, container, source and the prefix VERBATIM (no widening); an unregistered source or a foreign
//    container is refused and the store is never called;
//  - the catalog's `likePrefix` turns ANY prefix (including `%`, `_` and `\`) into a LIKE pattern that matches exactly the ids
//    starting with that literal prefix (checked against a reference LIKE matcher), so a wildcard in a key or author can never
//    widen the match to another author or tenant;
//  - structural: the push-inbox store's SQL never uses LIKE/ILIKE for the prefix (it uses starts_with).
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { IngestSourcedPushEvent } from "../packages/connectors/runtime/src/app/ingest-sourced-push-event.ts";
import { likePrefix } from "../packages/indexing/src/adapters/postgres/pg-document-catalog.ts";

const ALPHABET = ["a", "b", "u", "1", "%", "_", "\\", "/", "-"];
const str = (n: number, seed: number) => Array.from({ length: n }, (_, i) => ALPHABET[(seed * 31 + i * 7 + i * i) % ALPHABET.length]).join("");
const live = { allowed: 0, refused: 0, matched: 0 };

/** Reference semantics of `LIKE pattern` with the default `\` escape: `%` any run, `_` one char, `\x` literal x. */
function like(pattern: string, value: string): boolean {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") re += `${(pattern[++i] ?? "\\").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
    else if (ch === "%") re += "[\\s\\S]*";
    else if (ch === "_") re += "[\\s\\S]";
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${re}$`).test(value);
}

class LiteralPrefixLaw extends Law {
  problems: string[] = [];
  given() { this.problems = []; }
  actions() {
    return [
      action("gate", { src: Gen.int(0, 2), ref: Gen.int(0, 2), p: Gen.int(0, 50) }, async ({ src, ref, p }) => {
        const calls: unknown[][] = [];
        const useCase = new IngestSourcedPushEvent({
          pushInboxStore: { enqueue: async () => undefined, deleteUpsertsForDocument: async () => 0, deleteUpsertsForPrefix: async (...a: unknown[]) => (calls.push(a), 3) } as never,
          sources: [{ source: "agent-notes", containerRef: "agent-notes", scopesAllowed: () => true }],
        });
        const source = ["agent-notes", "webhook", "agent-notes "][src]!;
        const container = ["agent-notes", "other", "agent-notes/"][ref]!;
        const prefix = `${str(8, p)}/`;
        const allowed = src === 0 && ref === 0;
        let out: number | "refused" = "refused";
        try { out = await useCase.dropUpsertsForPrefix("tenant-1", source, container, prefix); } catch { /* refused */ }
        live[allowed ? "allowed" : "refused"]++;
        if (allowed && (out !== 3 || JSON.stringify(calls) !== JSON.stringify([["tenant-1", "agent-notes", "agent-notes", prefix, undefined]]))) this.problems.push(`allowed call mangled: ${JSON.stringify(calls)}`);
        if (!allowed && (out !== "refused" || calls.length > 0)) this.problems.push(`${source}/${container} reached the store`);
      }),
      action("like_prefix", { n: Gen.int(0, 6), s: Gen.int(0, 400), m: Gen.int(0, 400) }, async ({ n, s, m }) => {
        const prefix = str(n, s);
        const pattern = likePrefix(prefix)!;
        // Candidates: the prefix itself, extensions, a wildcard-widened sibling, and unrelated strings.
        const candidates = [prefix, `${prefix}x`, `${prefix}/k`, str(8, m), `${str(n, m)}/z`, prefix.replace(/[%_\\]/g, "a"), prefix.slice(0, -1), `x${prefix}`];
        for (const id of candidates) {
          live.matched++;
          if (like(pattern, id) !== id.startsWith(prefix)) this.problems.push(`likePrefix(${JSON.stringify(prefix)}) ${like(pattern, id) ? "matches" : "misses"} ${JSON.stringify(id)}`);
        }
        if (likePrefix(undefined) !== null) this.problems.push("no prefix must mean no filter (null)");
      }),
    ];
  }
  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}
lawTest(() => new LiteralPrefixLaw());
afterAll(() => {
  if (live.allowed + live.refused + live.matched > 0) for (const k of ["allowed", "refused", "matched"] as const) expect(live[k], `${k} arm never ran`).toBeGreaterThan(0);
});

const ROOT = join(import.meta.dirname, "..");
const store = readFileSync(join(ROOT, "packages/connectors/runtime/src/adapters/postgres/pg-push-inbox-store.ts"), "utf8");
class PushInboxNoLikeLaw extends Law {
  given() {}
  actions() { return [action("scan", {}, async () => {})]; }
  check(c: C) {
    c.verify(/DELETE_UPSERTS_FOR_PREFIX_SQL[\s\S]*?starts_with\(/.test(store), "prefix delete lost its starts_with predicate (liveness)");
    const sql = [...store.matchAll(/`([^`]*(?:SELECT|DELETE|UPDATE)[^`]*)`/g)].map((m) => m[1]!);
    c.verify(sql.length > 0, "found no SQL templates: the scan is blind");
    for (const q of sql) c.verify(!/\b(I?LIKE|SIMILAR TO)\b/i.test(q), `push-inbox store SQL uses a pattern match: ${q.trim().slice(0, 80)}`);
  }
}
lawTest(() => new PushInboxNoLikeLaw());
