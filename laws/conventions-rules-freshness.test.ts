// Sourced-rules freshness law (docs/plans/plan-conventions-sourced-rules.md R25; always runs: no database). The REAL reverifyRule / reverifyRules against an
// obviously-correct brute-force oracle written here (try every window, take the minimum), over random files that are edited above, below and inside a
// quoted span, with duplicated quotes, deleted and unreadable files.
//
// Properties, after every action:
//   1. ORACLE: a rule is fresh iff its quote is in its cited lines, or (span length 1..MAX_RULE_SPAN_LINES) some window of the SAME length holds the exact
//      normalised text; otherwise stale. A missing/unreadable file or an empty quote is stale.
//   2. SOUND: whatever lines `fresh` returns pass verifyVerbatim at those lines, with the same span length as cited.
//   3. NEAREST: relocation picks the window whose start is nearest the cited start; a tie goes to the EARLIER window (documented rule, see `nearest`).
//   4. PARTITION: reverifyRules splits the input into fresh + stale (order kept, nothing lost, nothing in both); stale ones are returned untouched and a
//      fresh one differs from its input only in its line numbers. Stale is therefore never in `fresh`, which is the only list the renderer takes.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { MAX_RULE_SPAN_LINES } from "../packages/conventions/src/domain/caps.ts";
import { normaliseRuleSpan, verifyVerbatim } from "../packages/conventions/src/domain/rules/normalise.ts";
import { reverifyRule, reverifyRules, type CitedRule } from "../packages/conventions/src/domain/rules/freshness.ts";

// A small vocabulary so duplicates, near-duplicates and blank lines are common.
const VOCAB = [
  "Never import the adapters package from the domain package.",
  "- Always run the full test suite before opening a pull request.",
  "Do not commit generated files to the repository root.",
  "1. All new modules must expose a single barrel file.",
  "**Never** use default exports.",
  "  Never   import   the adapters   package from the domain package.  ", // same quote as VOCAB[0] after N1
  "",
  "## Heading",
  "Some unrelated prose that carries no rule at all.",
  "Never import the adapters package from the domain package.\u200B", // zero-width: N1 drops it
];

class Rng {
  constructor(private s: number) {}
  next(n: number): number { this.s = (Math.imul(this.s, 1103515245) + 12345) & 0x7fffffff; return this.s % n; }
}
const PATHS = ["a.md", "b.md", "gone.md"] as const;

/** Oracle. Normalised text of lines s..e (1-based) of content, by the one shared definition of "verbatim". */
const norm = (content: string, s: number, e: number): string => normaliseRuleSpan(content.split("\n").slice(s - 1, e).join("\n"));
const holds = (content: string, text: string, s: number, e: number): boolean => text.length > 0 && norm(content, s, e).includes(text);

type Verdict = { fresh: false } | { fresh: true; s: number; e: number };
function oracle(rule: CitedRule, content: string | undefined): Verdict {
  if (content === undefined || rule.text === "") return { fresh: false };
  if (holds(content, rule.text, rule.startLine, rule.endLine)) return { fresh: true, s: rule.startLine, e: rule.endLine };
  const len = rule.endLine - rule.startLine + 1;
  if (len < 1 || len > MAX_RULE_SPAN_LINES) return { fresh: false };
  const total = content.split("\n").length;
  let best: number | null = null;
  for (let s = 1; s + len - 1 <= total; s++) {
    if (!holds(content, rule.text, s, s + len - 1)) continue;
    // nearest(): smaller distance wins; on a tie the earlier window (smaller start) wins.
    if (best === null || Math.abs(s - rule.startLine) < Math.abs(best - rule.startLine)) best = s;
  }
  return best === null ? { fresh: false } : { fresh: true, s: best, e: best + len - 1 };
}

class ConventionsRulesFreshnessLaw extends Law {
  files = new Map<string, string | undefined>();
  rules: CitedRule[] = [];
  problems: string[] = [];

  override async beforeRun() {
    this.problems = [];
    this.build(1);
  }
  given() {}
  override runs() { return 150; }
  override maxActions() { return 25; }

  private build(seed: number) {
    const r = new Rng(seed);
    const mk = () => Array.from({ length: 4 + r.next(14) }, () => VOCAB[r.next(VOCAB.length)]!).join("\n");
    this.files = new Map([["a.md", mk()], ["b.md", mk()], ["gone.md", undefined]]);
    this.rules = [];
    for (let i = 0; i < 6; i++) {
      const path = r.next(7) === 0 ? "gone.md" : r.next(2) ? "a.md" : "b.md";
      const content = this.files.get(path) ?? "x\ny\nz";
      const total = content.split("\n").length;
      const len = 1 + r.next(r.next(4) === 0 ? 7 : 3); // sometimes longer than MAX_RULE_SPAN_LINES
      const startLine = 1 + r.next(total);
      const text = norm(content, startLine, startLine + len - 1);
      this.rules.push({ path, text, startLine, endLine: startLine + len - 1 });
    }
    this.rules.push({ path: "a.md", text: "", startLine: 1, endLine: 1 }); // an empty quote is never fresh
    this.rules.push({ path: "a.md", text: "Never import the adapters package from the domain package.", startLine: 50, endLine: 52 }); // cited past the end
  }

  private editable(path: string): string[] | undefined {
    const c = this.files.get(path);
    return c === undefined ? undefined : c.split("\n");
  }
  private put(path: string, lines: string[]) { this.files.set(path, lines.join("\n")); }

  /** Everything above, after every action. */
  private audit(when: string) {
    for (const rule of this.rules) {
      const content = this.files.get(rule.path);
      const got = reverifyRule(rule, content);
      const want = oracle(rule, content);
      const tag = `${when}: ${JSON.stringify(rule)} over ${JSON.stringify(content)}`;
      if (got.state === "stale") {
        if (want.fresh) this.problems.push(`${tag} -> stale but the oracle says fresh at ${want.s}-${want.e}`);
        continue;
      }
      if (!want.fresh) { this.problems.push(`${tag} -> fresh at ${got.startLine}-${got.endLine} but the oracle says stale`); continue; }
      if (got.startLine !== want.s || got.endLine !== want.e) this.problems.push(`${tag} -> relocated to ${got.startLine}-${got.endLine}, nearest (earlier on a tie) is ${want.s}-${want.e}`);
      if (!verifyVerbatim(content!, { text: rule.text, startLine: got.startLine, endLine: got.endLine })) this.problems.push(`${tag} -> fresh lines ${got.startLine}-${got.endLine} fail verifyVerbatim`);
      if (!holds(content!, rule.text, got.startLine, got.endLine)) this.problems.push(`${tag} -> fresh lines ${got.startLine}-${got.endLine} do not hold the quote (oracle)`);
      const cited = holds(content!, rule.text, rule.startLine, rule.endLine);
      if (!cited && got.endLine - got.startLine !== rule.endLine - rule.startLine) this.problems.push(`${tag} -> relocated span length changed`);
    }
    const before = JSON.stringify(this.rules);
    const { fresh, stale } = reverifyRules(this.rules, (p) => this.files.get(p));
    if (JSON.stringify(this.rules) !== before) this.problems.push(`${when}: reverifyRules mutated its input`);
    if (fresh.length + stale.length !== this.rules.length) this.problems.push(`${when}: partition lost or duplicated rules`);
    let fi = 0, si = 0;
    for (const rule of this.rules) {
      const want = oracle(rule, this.files.get(rule.path));
      if (want.fresh) {
        const f = fresh[fi++];
        if (!f || f.path !== rule.path || f.text !== rule.text || f.startLine !== want.s || f.endLine !== want.e) this.problems.push(`${when}: ${JSON.stringify(rule)} should be next in fresh at ${want.s}-${want.e}, got ${JSON.stringify(f)}`);
      } else {
        const s = stale[si++];
        if (JSON.stringify(s) !== JSON.stringify(rule)) this.problems.push(`${when}: ${JSON.stringify(rule)} should be next in stale, untouched, got ${JSON.stringify(s)}`);
      }
    }
  }

  actions() {
    const where = { path: Gen.choice([...PATHS]), at: Gen.int(0, 40), pick: Gen.int(0, VOCAB.length - 1), n: Gen.int(1, 4) };
    const act = (name: string, extra: Record<string, ReturnType<typeof Gen.int>>, fn: (a: Record<string, number>) => void) =>
      action(name, { ...extra } as never, async (a: never) => { fn(a as Record<string, number>); this.audit(name); });
    return [
      action("regenerate", { seed: Gen.int(1, 1_000_000) }, async ({ seed }) => { this.build(seed); this.audit(`regenerate ${seed}`); }),
      action("insertLines", { ...where, rule: Gen.int(0, 7), where: Gen.choice(["above", "below", "within", "anywhere"] as const) }, async ({ path, at, pick, n, rule, where: w }) => {
        const lines = this.editable(path);
        if (!lines) return;
        const r = this.rules[rule]!;
        const ins = Array.from({ length: n }, (_, k) => VOCAB[(pick + k) % VOCAB.length]!);
        const span = r.path === path ? r : { startLine: 1, endLine: 1 };
        const idx = w === "above" ? Math.max(0, span.startLine - 1 - (at % 3)) : w === "below" ? span.endLine + (at % 3) : w === "within" ? span.startLine + (at % Math.max(1, span.endLine - span.startLine + 1)) : at % (lines.length + 1);
        lines.splice(Math.min(idx, lines.length), 0, ...ins);
        this.put(path, lines);
        this.audit(`insertLines ${w}`);
      }),
      action("duplicateSpan", { rule: Gen.int(0, 7), gap: Gen.int(0, 6), below: Gen.bool() }, async ({ rule, gap, below }) => {
        const r = this.rules[rule]!;
        const lines = this.editable(r.path);
        if (!lines) return;
        const span = lines.slice(r.startLine - 1, r.endLine);
        if (span.length === 0) return;
        const idx = below ? Math.min(lines.length, r.endLine + gap) : Math.max(0, r.startLine - 1 - gap);
        lines.splice(idx, 0, ...span);
        this.put(r.path, lines);
        this.audit(`duplicateSpan ${below ? "below" : "above"}`);
      }),
      action("replaceLine", { ...where }, async ({ path, at, pick }) => {
        const lines = this.editable(path);
        if (!lines) return;
        lines[at % lines.length] = VOCAB[pick]!;
        this.put(path, lines);
        this.audit("replaceLine");
      }),
      action("deleteLines", { ...where }, async ({ path, at, n }) => {
        const lines = this.editable(path);
        if (!lines) return;
        lines.splice(at % lines.length, n);
        this.put(path, lines.length ? lines : [""]);
        this.audit("deleteLines");
      }),
      action("unreadable", { path: Gen.choice([...PATHS]) }, async ({ path }) => { this.files.set(path, undefined); this.audit("unreadable"); }),
      action("restore", { path: Gen.choice([...PATHS]), seed: Gen.int(1, 1000) }, async ({ path, seed }) => {
        const r = new Rng(seed);
        this.files.set(path, Array.from({ length: 3 + r.next(10) }, () => VOCAB[r.next(VOCAB.length)]!).join("\n"));
        this.audit("restore");
      }),
      act("noop", {}, () => {}),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 5).join("\n"));
  }
}

lawTest(() => new ConventionsRulesFreshnessLaw());
