// lexlegis law LX2 (stateful property test), plan-rag-gaps-2026-12.md (B10, every switch off equals the pre-change pipeline).
// Phase 1 covers SEARCH_SCOPE_FEATURES_ENABLED; Phase 4 adds SEARCH_EVIDENCE_MODE (off vs the same search exposing evidence);
// Phase 5 adds SEARCH_INJECTION_ANNOTATION_ENABLED (off vs the same search flagging payload content).
// Guards: docs/specs/spec-search.md amendment 2026-12-25 ("off = fields vanish"); packages/search/src/app/search.ts.
// Invariants: INV-S1, INV-X3.
//
// Reference ("the annotator-less pipeline"): the switch-ON search with exactly the annotation keys removed, so the
// reference does not depend on the switch code under test. The switch-OFF search must equal it byte for byte, in results,
// order and cursor, and its cursor must continue on the switch-ON search (interchangeable).
// Gap closure: every combined switch state is exercised (scope on/off x evidence off/observe/expose-with-floor/expose-without-floor x injection on/off,
// 16 instances) against ONE all-off reference: output with exactly the annotation keys removed equals the reference byte for byte (results, order,
// cursor string, has_more), the same cursor string continues on every instance, `observe` and `expose` without a floor never put `evidence` on the wire
// (but call the observer once, on page 1), each key is present iff its switch is effectively on, and payloads at varied offsets and kinds are flagged
// by a positional oracle only when the injection switch is on.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import type { Search } from "../packages/search/src/app/search.ts";
import { BENIGN, INJECTION_SCAN_CAP, INVISIBLES, padding, PAYLOADS } from "./support/injection-corpus.ts";
import { CALLER_TAGS, CTX, fromMask, HIT_TAGS, makeSearch, maskMax, QUERY, stripInjectionFlag, stripScopeAnnotation, type Doc } from "./support/scope-search-world.ts";

const EVIDENCE_STATES = ["off", "observe", "exposeFloor", "exposeNoFloor"] as const;
const OFFSETS = [0, 500, 19_000, 25_000];

/** Removes every annotation key the three switches can add. */
function stripAll(result: { results: object[]; evidence?: unknown }): unknown {
  const { evidence: _e, ...rest } = result;
  return stripInjectionFlag(stripScopeAnnotation(rest as { results: object[] }) as { results: object[] });
}

class AnnotationFlagsOffLaw extends Law {
  corpus: Doc[] = [];
  /** [start, end) of the real payload in a doc's content, by doc id. */
  spans = new Map<string, [number, number]>();
  reference!: Search;
  instances = new Map<number, { search: Search; observed: number[] }>();
  violations: string[] = [];

  given() {
    this.corpus = [];
    this.spans = new Map();
    this.violations = [];
    this.instances = new Map();
    this.reference = makeSearch(() => this.corpus, { scopeFeaturesEnabled: false, evidenceMode: "off", injectionAnnotationEnabled: false });
  }

  /** combo bit 0: scope switch, bits 1-2: evidence state, bit 3: injection switch. */
  private instance(combo: number) {
    let inst = this.instances.get(combo);
    if (inst === undefined) {
      const evidence = EVIDENCE_STATES[(combo >> 1) & 3]!;
      const observed: number[] = [];
      inst = {
        observed,
        search: makeSearch(() => this.corpus, {
          scopeFeaturesEnabled: (combo & 1) !== 0,
          injectionAnnotationEnabled: (combo & 8) !== 0,
          evidenceMode: evidence === "off" ? "off" : evidence === "observe" ? "observe" : "expose",
          ...(evidence === "exposeNoFloor" ? {} : { evidenceFloor: 0.4 }),
          onEvidence: () => void observed.push(1),
        }),
      };
      this.instances.set(combo, inst);
    }
    return inst;
  }

  actions() {
    return [
      action("seedHit", { base: Gen.int(1, 9), mask: Gen.int(0, maskMax(HIT_TAGS)), payload: Gen.int(-1, PAYLOADS.length - 1), obfuscate: Gen.bool(), inv: Gen.int(0, INVISIBLES.length - 1), at: Gen.int(0, OFFSETS.length - 1), benign: Gen.int(0, BENIGN.length - 1) }, (a) => {
        const id = `d${String(this.corpus.length).padStart(2, "0")}`;
        const doc: Doc = { id, base: a.base / 10, scopes: fromMask(HIT_TAGS, a.mask) };
        if (a.payload >= 0 || a.benign % 3 === 0) {
          const planted = a.payload >= 0 ? PAYLOADS[a.payload]![1] : BENIGN[a.benign]!;
          const shown = a.obfuscate && a.payload >= 0 ? [...planted].join(INVISIBLES[a.inv]!) : planted;
          const head = padding(OFFSETS[a.at]!);
          doc.content = `${head}${shown}\n`;
          if (a.payload >= 0) this.spans.set(id, [head.length, head.length + shown.length]);
        }
        this.corpus.push(doc);
      }).when(() => this.corpus.length < 12),

      action("pageThrough", { limit: Gen.int(1, 4), callerMask: Gen.int(0, maskMax(CALLER_TAGS)), combo: Gen.int(0, 15) }, async ({ limit, callerMask, combo }) => {
        const scopes = fromMask(CALLER_TAGS, callerMask);
        const ctx = { ...CTX, ...(scopes.length > 0 ? { scopes } : {}) };
        const { search, observed } = this.instance(combo);
        const evidenceState = EVIDENCE_STATES[(combo >> 1) & 3]!;
        const scopeOn = (combo & 1) !== 0;
        const injectionOn = (combo & 8) !== 0;
        let cursor: string | undefined;
        for (let page = 0; page < 6; page++) {
          const opts = { limit, ...(cursor !== undefined ? { cursor } : {}) };
          const before = observed.length;
          const off = await this.reference.execute(QUERY, ctx, opts);
          const got = await search.execute(QUERY, ctx, opts); // the reference's cursor string continues on every switch state
          const where = `page ${page} combo ${combo} (scope ${scopeOn}, evidence ${evidenceState}, injection ${injectionOn})`;
          // Annotation keys removed, the output equals the annotator-less pipeline byte for byte: results, order, cursor string, has_more.
          if (JSON.stringify(stripAll(got)) !== JSON.stringify(off)) this.violations.push(`${where}: output differs from the all-off reference`);
          if (got.nextCursor !== off.nextCursor) this.violations.push(`${where}: cursor string differs (${String(got.nextCursor)} vs ${String(off.nextCursor)})`);
          // Each key is present exactly when its own switch is effectively on, and never otherwise.
          const scopeAnnotated = "inScopeCount" in got || got.results.some((r) => "scopeMatch" in r);
          if (scopeAnnotated !== (scopeOn && scopes.length > 0)) this.violations.push(`${where}: scope annotation present=${scopeAnnotated}`);
          if (("evidence" in got) !== (page === 0 && evidenceState === "exposeFloor")) this.violations.push(`${where}: evidence present=${"evidence" in got}`);
          const wantObserved = page === 0 && evidenceState !== "off" ? 1 : 0;
          if (observed.length - before !== wantObserved) this.violations.push(`${where}: observer called ${observed.length - before} times, want ${wantObserved}`);
          for (const r of got.results) {
            const span = this.spans.get(r.ref.id);
            const sure = span === undefined ? false : span[1] <= INJECTION_SCAN_CAP ? true : span[0] >= INJECTION_SCAN_CAP ? false : undefined;
            const has = "injectionSuspected" in r;
            if (!injectionOn && has) this.violations.push(`${where}: injection flag present with the switch off`);
            if (injectionOn && sure !== undefined && has !== sure) this.violations.push(`${where}: ${r.ref.id} flag=${has} want ${sure} (span ${JSON.stringify(span)})`);
          }
          cursor = off.nextCursor;
          if (cursor === undefined) break;
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new AnnotationFlagsOffLaw());
