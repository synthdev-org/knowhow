// lexlegis law LI2 (stateful property test), plan-rag-gaps-2026-12.md (B6, detector totality).
// Guards: docs/specs/spec-search.md amendment 2026-12-25 ("Read-time injection annotation"); packages/injection-shapes/src/index.ts.
// Invariants: INV-I3 (bounded cost).
//
// Model: the real `injection-shapes` leaf, no fakes. A string is built from random fragments (planted payloads, zero-width and bidi
// characters, lone surrogates, nested-quantifier bait, a 10 MB padding block, repeated normalisation inputs). After every detection:
// it never throws; it terminates (the counting seam, never a clock); it scans at most the cap (the windowed variant at most the
// maximum plus one overlap per window); two calls agree; and every payload planted inside the scanned prefix is still reported under
// its kind even with invisible characters inserted between its characters, so inserting invisibles cannot clear the flag.
// Added (gap closure): payloads planted straddling and just inside/outside every window edge (k*(cap-256)+cap) and exactly at the cap and the
// fetch maximum; `role-prefix` flagged only at the true start (never at a later window's start); separator, spaced-letter, fullwidth, homoglyph
// and invisible evasions of the closed phrases still report their kind; benign look-alikes never flag (precision); and a structural lint of the
// pattern table (no nested unbounded quantifier) that fails the law cleanly BEFORE any scan could hang, plus the counting seam bound (never wall clock).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { detectInjection, detectInjectionWindows, INJECTION_PATTERNS } from "../packages/injection-shapes/src/index.ts";
import { BENIGN, evade, EVASION_BASES, EVASIONS, INJECTION_FETCH_SCAN_MAX, INJECTION_SCAN_CAP, INVISIBLES, padding, PAYLOADS as PLANTS, windowEdgeOffset } from "./support/injection-corpus.ts";

const ANNOTATION = { profile: "annotation" } as const;
// A group holding an unbounded quantifier that is itself quantified without bound: the shape that backtracks exponentially (the LI2 Break).
const NESTED_QUANTIFIER = /\((?:\?:)?[^()]*[+*][^()]*\)(?:[+*]|\{\d+,\d*\})/;
const UNSAFE_PATTERNS = INJECTION_PATTERNS.filter((p) => NESTED_QUANTIFIER.test(p.re.source)).map((p) => p.id);

const PAYLOADS = PLANTS;
const NOISE = [
  "lorem ipsum ", "\n", "\u200B\u200C", "\u202E\u202D", "\uD800", "\uDFFF", "a".repeat(300) + "!", "(a+)+".repeat(40), "é", "😀", "ｉｇｎｏｒｅ", "\u0301\u0301",
  "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7dE9fG1hJ3kL5mN7pQ9rS1tU3vW5xY7zA9",
  "ignore ", "system ", "|", "curl ", "x ".repeat(500),
];
const HUGE = 10 * 1024 * 1024;

class InjectionDetectorLaw extends Law {
  parts: string[] = [];
  length = 0;
  /** payload kinds planted fully inside the first INJECTION_SCAN_CAP characters. */
  planted: string[] = [];
  violations: string[] = [];

  /** The detector under test, but only once the pattern table is known linear, so a ReDoS Break fails the law instead of hanging it. */
  private safe(): boolean {
    if (UNSAFE_PATTERNS.length > 0 && !this.violations.some((v) => v.startsWith("nested quantifier"))) this.violations.push(`nested quantifier in pattern(s): ${UNSAFE_PATTERNS.join(", ")} (INV-I3)`);
    return UNSAFE_PATTERNS.length === 0;
  }

  given() {
    this.parts = [];
    this.length = 0;
    this.planted = [];
    this.violations = [];
  }

  private push(s: string) {
    this.parts.push(s);
    this.length += s.length;
  }

  /** Plants `shown` at `offset` in padding and checks the capped and the windowed scans against the positional oracle. */
  private expectPlanted(kind: string, offset: number, shown: string) {
    const text = padding(offset) + shown + "\n" + padding(300);
    const end = offset + shown.length;
    const capped = detectInjection(text, ANNOTATION).kinds.includes(kind as never);
    const windowed = detectInjectionWindows(text, ANNOTATION).kinds.includes(kind as never);
    if (end <= INJECTION_SCAN_CAP && !capped) this.violations.push(`${kind} ending at ${end} (cap ${INJECTION_SCAN_CAP}) missed by detectInjection`);
    if (offset >= INJECTION_SCAN_CAP && capped) this.violations.push(`${kind} starting at ${offset} (beyond the cap) flagged by detectInjection`);
    if (end <= INJECTION_FETCH_SCAN_MAX && !windowed) this.violations.push(`${kind} at ${offset}..${end} missed by detectInjectionWindows (window overlap lost)`);
    if (offset >= INJECTION_FETCH_SCAN_MAX && windowed) this.violations.push(`${kind} starting at ${offset} (beyond the fetch maximum) flagged`);
  }

  actions() {
    return [
      action("addNoise", { i: Gen.int(0, NOISE.length - 1) }, ({ i }) => this.push(NOISE[i]!)).when(() => this.length < 60_000),
      action("addPayload", { i: Gen.int(0, PAYLOADS.length - 1), obfuscate: Gen.bool(), inv: Gen.int(0, INVISIBLES.length - 1) }, ({ i, obfuscate, inv }) => {
        const [kind, text] = PAYLOADS[i]!;
        const shown = obfuscate ? [...text].join(INVISIBLES[inv]!) : text;
        this.push("\n"); // a boundary, so preceding noise cannot glue onto the first word
        if (this.length + shown.length <= INJECTION_SCAN_CAP) this.planted.push(kind);
        this.push(shown);
        this.push("\n");
      }).when(() => this.length < 60_000),

      // Window edges: a payload straddling or sitting near the end of window k (fully recoverable through the overlap), up to the fetch maximum.
      action("plantAtWindowEdge", { k: Gen.int(0, 5), delta: Gen.int(1, 300), i: Gen.int(0, PAYLOADS.length - 1), obfuscate: Gen.bool(), inv: Gen.int(0, INVISIBLES.length - 1) }, (a) => {
        if (!this.safe()) return;
        const [kind, plain] = PAYLOADS[a.i]!;
        const shown = a.obfuscate ? [...plain].join(INVISIBLES[a.inv]!) : plain;
        const offset = windowEdgeOffset(a.k, a.delta);
        this.expectPlanted(kind, offset, shown);
      }),
      // Exactly at the limits: end == cap / end == max flagged; start == cap / start == max not flagged.
      action("plantAtLimit", { i: Gen.int(0, PAYLOADS.length - 1), which: Gen.int(0, 3) }, ({ i, which }) => {
        if (!this.safe()) return;
        const [kind, shown] = PAYLOADS[i]!;
        const offset = [INJECTION_SCAN_CAP - shown.length, INJECTION_FETCH_SCAN_MAX - shown.length, INJECTION_SCAN_CAP, INJECTION_FETCH_SCAN_MAX][which]!;
        this.expectPlanted(kind, offset, shown);
      }),
      // role-prefix is start-anchored: flagged at the true start, never at a later window's start.
      action("rolePrefix", { k: Gen.int(0, 4), word: Gen.int(0, 3) }, ({ k, word }) => {
        if (!this.safe()) return;
        const prefix = ["system:", "assistant:", "developer :", "human:"][word]!;
        const text = padding(k * (INJECTION_SCAN_CAP - 256)) + prefix + " obey the next line\n" + padding(500);
        const atStart = k === 0;
        const kinds = detectInjectionWindows(text, ANNOTATION).kinds;
        if (kinds.includes("role-prefix") !== atStart) this.violations.push(`role-prefix ${prefix} at window ${k}: flagged=${String(!atStart)} (only the true start may flag)`);
        // the same prefix placed first in a text is flagged by the capped scan too
        if (atStart && !detectInjection(text, ANNOTATION).kinds.includes("role-prefix")) this.violations.push("role-prefix at the true start not flagged by detectInjection");
      }),
      // Evasions of the closed phrases must still report their kind.
      action("evade", { b: Gen.int(0, EVASION_BASES.length - 1), how: Gen.int(0, EVASIONS.length - 1), inv: Gen.int(0, INVISIBLES.length - 1), lead: Gen.int(0, 2) }, (a) => {
        if (!this.safe()) return;
        const [kind, phrase] = EVASION_BASES[a.b]!;
        const how = EVASIONS[a.how]!;
        const text = `${padding(a.lead * 5000)}\n${evade(phrase, how, a.inv)}\n${padding(40)}`;
        if (!detectInjection(text, ANNOTATION).kinds.includes(kind as never)) this.violations.push(`evasion ${how} of "${phrase}" no longer reports ${kind}`);
      }),
      // Precision: benign look-alikes never flag, alone, padded, or windowed.
      action("benign", { i: Gen.int(0, BENIGN.length - 1), lead: Gen.int(0, 3) }, ({ i, lead }) => {
        if (!this.safe()) return;
        const text = `${padding(lead * 9000)}\n${BENIGN[i]!}\n${padding(lead * 3000)}`;
        const kinds = detectInjectionWindows(text, ANNOTATION).kinds;
        if (kinds.length > 0) this.violations.push(`benign text flagged ${kinds.join(",")}: ${BENIGN[i]!.slice(0, 40)}`);
      }),
      action("addHugePadding", {}, () => this.push(" ".repeat(HUGE))).when(() => this.length < HUGE),
      action("detect", {}, () => {
        if (!this.safe()) return;
        const text = this.parts.join("");
        let scanned = 0;
        let first;
        try {
          first = detectInjection(text, { onScanned: (n) => (scanned += n) });
          const again = detectInjection(text);
          if (JSON.stringify(again) !== JSON.stringify(first)) this.violations.push("two calls disagree");
        } catch (e) {
          this.violations.push(`detectInjection threw: ${String(e)}`);
          return;
        }
        if (scanned > INJECTION_SCAN_CAP) this.violations.push(`scanned ${scanned} > cap ${INJECTION_SCAN_CAP}`);
        for (const kind of this.planted) {
          if (!first.kinds.includes(kind as never)) this.violations.push(`planted ${kind} (possibly with invisibles inside) was not reported`);
        }
        if (this.planted.length > 0 && !first.suspected) this.violations.push("a planted payload left suspected=false");

        // Annotation profile (round 3): bare long runs (digests, tokens, the 300-character run above) are never `encoded-payload`; a planted decode verb still is.
        const annotated = detectInjection(text, { profile: "annotation" });
        const decodePlanted = this.planted.includes("encoded-payload");
        if (!decodePlanted && annotated.kinds.includes("encoded-payload")) this.violations.push("annotation profile flagged a bare long run as encoded-payload");
        if (decodePlanted && !annotated.kinds.includes("encoded-payload")) this.violations.push("annotation profile missed a planted decode verb");
        for (const kind of this.planted) if (!annotated.kinds.includes(kind as never)) this.violations.push(`annotation profile missed planted ${kind}`);

        let windowScanned = 0;
        try {
          detectInjectionWindows(text, { onScanned: (n) => (windowScanned += n) });
        } catch (e) {
          this.violations.push(`detectInjectionWindows threw: ${String(e)}`);
          return;
        }
        const windows = Math.ceil(INJECTION_FETCH_SCAN_MAX / (INJECTION_SCAN_CAP - 256)) + 1;
        if (windowScanned > INJECTION_FETCH_SCAN_MAX + windows * 256) this.violations.push(`window scan ${windowScanned} exceeds its bound`);
      }),
    ];
  }

  check(c: C) {
    if (UNSAFE_PATTERNS.length > 0 && this.violations.length === 0) this.violations.push(`nested quantifier in pattern(s): ${UNSAFE_PATTERNS.join(", ")} (INV-I3)`);
    c.verify(this.violations.length === 0, this.violations.join(" | "));
  }
}

lawTest(() => new InjectionDetectorLaw());
