// lexlegis law LS1 (stateful property test), plan-rag-gaps-2026-12.md Phase 1 (B1, scope annotation).
// Guards: docs/specs/spec-search.md amendment 2026-12-25 "Scope annotation"; docs/specs/spec-fact-context.md amendment
// 2026-12-25; packages/search/src/domain/scope-match.ts, app/annotate-scope.ts, app/search.ts annotateScopes.
// Invariants: INV-S1, INV-S3, INV-S4, and INV-S2 only in the sense below.
//
// Model: real Search with the annotation on, against a fake IndexQuery over a random tagged corpus; the same corpus is also
// searched by an annotator-less Search (switch off). Oracle for scope_match is written independently of scope-match.ts.
// What is asserted, exactly: (S1) with no `scopes` key AND with `scopes: []` no scope field appears; (S3/S4) every hit's
// scope_match equals the oracle, over look-alike tags (notebook:x, project: with an empty value, globalx, case variants, a
// 130-character tag), and in_scope_count equals the non-`other` hits; (S2, narrow) results, order and cursor of a NON-strict
// page equal the annotator-less pipeline's on the same corpus and cursor, including when the caller's scopes change between
// pages. INV-S2's ranking half (the annotation never feeds the ranker) is pinned by
// packages/search/src/domain/ranking-scope-snapshot.test.ts and laws/ranking-monotonicity.test.ts, not here. A strict request is
// also exercised: every hit is annotated per the oracle, no qualifying hit is `other`, and a cursor is accepted only under the
// same strict scope SET (order-insensitive), else InvalidCursorError (the full strict contract is LS2's).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import type { Search } from "../packages/search/src/app/search.ts";
import { InvalidCursorError } from "../packages/search/src/domain/cursor.ts";
import { StrictScopeError } from "../packages/search/src/app/errors.ts";
import { CALLER_TAGS as BASE_CALLER_TAGS, CTX, fromMask, HIT_TAGS as BASE_HIT_TAGS, makeSearch, maskMax, QUERY, stripScopeAnnotation, type Doc } from "./support/scope-search-world.ts";

// Look-alikes that a prefix/substring/case-folding implementation would misclassify. A caller holding the exact look-alike
// tag still matches nothing but its own exact kind (oracle below).
const LONG = `project:${"x".repeat(130)}`;
const LOOKALIKES = ["notebook:x", "project:", "globalx", "Global", "GLOBAL", "Project:a", "Group:g", "Note:r", "groupie:g", "xglobal", LONG];
const HIT_TAGS = [...BASE_HIT_TAGS, ...LOOKALIKES];
const CALLER_TAGS = [...BASE_CALLER_TAGS, ...LOOKALIKES];

type Match = "project" | "group" | "global" | "note" | "other";

// Independent oracle: first rule that holds, from a table.
function oracle(hit: string[] | null, caller: string[]): Match {
  // A hit with no fact-context row (summary, community) has no tags to match: `other` whenever the caller sent scopes (INV-S3).
  if (hit === null) return "other";
  const tags = hit;
  if (tags.some((t) => t.startsWith("note:"))) return tags.some((t) => t.startsWith("note:") && t !== "note:_" && caller.includes(t)) ? "note" : "other";
  const rules: Array<[Match, boolean]> = [
    ["project", tags.some((t) => t.startsWith("project:") && caller.includes(t))],
    ["group", tags.some((t) => t.startsWith("group:") && caller.includes(t))],
    ["global", tags.includes("global") || tags.length === 0],
  ];
  return rules.find(([, holds]) => holds)?.[0] ?? "other";
}

class ScopeAnnotationLaw extends Law {
  corpus: Doc[] = [];
  callerScopes: string[] = [];
  cursor: string | undefined;
  /** What minted the live cursor: null = a non-strict page, else the strict scope SET it was minted under. */
  cursorKey: string | null = null;
  /** The caller sent `scopes: []` explicitly (distinct from sending no `scopes`). */
  sendEmpty = false;
  finished = false;
  violations: string[] = [];
  on!: Search;
  off!: Search;

  given() {
    this.corpus = [];
    this.callerScopes = [];
    this.sendEmpty = false;
    this.cursor = undefined;
    this.cursorKey = null;
    this.finished = false;
    this.violations = [];
    this.on = makeSearch(() => this.corpus, { scopeFeaturesEnabled: true });
    this.off = makeSearch(() => this.corpus, { scopeFeaturesEnabled: false });
  }

  restart() {
    this.cursor = undefined;
    this.finished = false;
  }

  actions() {
    return [
      action("seedHit", { base: Gen.int(1, 9), mask: Gen.int(0, maskMax(HIT_TAGS)), mask2: Gen.int(0, maskMax(HIT_TAGS)), untagged: Gen.int(0, 5) }, ({ base, mask, mask2, untagged }) => {
        // untagged === 0: no fact-context row at all; 1: an empty tag list; 2-3: a sparse tag set (AND of two draws, so small
        // sets and single look-alikes are common); otherwise the dense generated tags.
        const scopes = untagged === 0 ? null : untagged === 1 ? [] : untagged <= 3 ? fromMask(HIT_TAGS, mask & mask2) : fromMask(HIT_TAGS, mask);
        this.corpus.push({ id: `d${String(this.corpus.length).padStart(2, "0")}`, base: base / 10, scopes });
        this.restart();
      }).when(() => this.corpus.length < 12),

      action("setCallerScopes", { mask: Gen.int(0, maskMax(CALLER_TAGS)), mask2: Gen.int(0, maskMax(CALLER_TAGS)), sparse: Gen.bool() }, ({ mask, mask2, sparse }) => {
        this.callerScopes = fromMask(CALLER_TAGS, sparse ? mask & mask2 : mask);
        this.sendEmpty = false;
        this.restart();
      }),

      // A scope change in the MIDDLE of pagination: the live cursor is kept (every other scope action discards it).
      action("changeScopesKeepCursor", { mask: Gen.int(0, maskMax(CALLER_TAGS)), mask2: Gen.int(0, maskMax(CALLER_TAGS)), reorder: Gen.bool() }, ({ mask, mask2, reorder }) => {
        const next = fromMask(CALLER_TAGS, mask & mask2);
        this.callerScopes = reorder ? [...this.callerScopes].reverse() : next;
        this.sendEmpty = false;
      }).when(() => this.cursor !== undefined),

      action("clearScopes", {}, () => {
        this.callerScopes = [];
        this.sendEmpty = false;
        this.restart();
      }),

      // `scopes: []` on the wire, which is not the same request as omitting `scopes`, and must also carry no scope field (S1).
      action("sendEmptyScopes", {}, () => {
        this.callerScopes = [];
        this.sendEmpty = true;
        this.restart();
      }),

      action("search", { limit: Gen.int(1, 5), strictRoll: Gen.int(0, 3) }, async ({ limit, strictRoll }) => {
        const strict = strictRoll === 0;
        const ctx = {
          ...CTX,
          ...(this.sendEmpty ? { scopes: [] } : this.callerScopes.length > 0 ? { scopes: this.callerScopes } : {}),
          ...(strict ? { scopeMode: "strict" as const } : {}),
        };
        const opts = { limit, ...(this.cursor !== undefined ? { cursor: this.cursor } : {}) };
        const setKey = strict ? JSON.stringify([...new Set(this.callerScopes)].sort()) : null;

        if (strict && (this.callerScopes.length === 0 || this.callerScopes.some((t) => t.length > 100))) {
          // Fail closed (S11): strict without scopes (none or `[]`), or with a 100+-character tag, is rejected, whatever the cursor says.
          try {
            await this.on.execute(QUERY, ctx, opts);
            this.violations.push("strict without usable scopes was answered");
          } catch (e) {
            if (!(e instanceof StrictScopeError)) this.violations.push(`strict without usable scopes threw ${String(e)}`);
          }
          return;
        }
        if (this.cursor !== undefined && this.cursorKey !== setKey) {
          // A cursor binds the strict scope set only: a non-strict cursor never replays under strict, nor the reverse.
          try {
            await this.on.execute(QUERY, ctx, opts);
            this.violations.push(`cursor minted under ${String(this.cursorKey)} accepted under ${String(setKey)}`);
          } catch (e) {
            if (!(e instanceof InvalidCursorError)) this.violations.push(`mismatched cursor threw ${String(e)}`);
          }
          this.restart();
          return;
        }

        const got = await this.on.execute(QUERY, ctx, opts);
        if (!strict) {
          const ref = await this.off.execute(QUERY, ctx, opts);
          // S2 (narrow): annotation changes nothing but its own keys, including the cursor.
          if (JSON.stringify(stripScopeAnnotation(got)) !== JSON.stringify(ref)) this.violations.push("results/order/cursor differ from the annotator-less pipeline");
        }

        if (this.callerScopes.length === 0) {
          // S1: no scopes sent, or `scopes: []`, => no scope field anywhere.
          if ("inScopeCount" in got || got.results.some((r) => "scopeMatch" in r)) this.violations.push(`scope fields present without scopes (sendEmpty=${this.sendEmpty})`);
        } else {
          const byId = new Map(this.corpus.map((d) => [d.id, d]));
          let nonOther = 0;
          for (const r of got.results) {
            const tags = byId.get(r.ref.id)!.scopes;
            const want = oracle(tags, this.callerScopes);
            if (r.scopeMatch !== want) this.violations.push(`${r.ref.id} tags ${JSON.stringify(tags)} caller ${JSON.stringify(this.callerScopes)}: scopeMatch ${String(r.scopeMatch)} want ${want}`);
            if (strict && tags !== null && want === "other") this.violations.push(`strict returned a non-qualifying hit ${r.ref.id}`);
            if (want !== "other") nonOther++;
          }
          if (got.inScopeCount !== nonOther) this.violations.push(`inScopeCount ${String(got.inScopeCount)} want ${nonOther}`);
        }
        this.cursor = got.nextCursor;
        this.cursorKey = setKey;
        this.finished = got.nextCursor === undefined;
      }).when(() => !this.finished),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new ScopeAnnotationLaw());
