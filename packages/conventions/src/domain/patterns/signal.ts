// Pattern signals (plan-conventions-pattern-catalog.md Phase 5; agent-assessed 2026-12-19; owner may overrule). A signal is a fixed,
// pure predicate over ONE already-measured fact (or a small fixed combination of them). It carries the fixed phrase the renderer prints
// and the family that makes it independent of other signals. Nothing here reads repository text: a signal sees item ids, N and M only.
import type { FrameworkEvidence, LayeringResult, MeasuredItem, PackageGraph } from "../dtos.js";

/** What a signal measured: `n` of `m` (a share), or a bare count when there is no population (`m` undefined). `itemIds` are the cited items. */
export interface Resolution {
  readonly n: number;
  readonly m?: number;
  readonly itemIds: readonly string[];
  /** The resolved item was flagged `discoverable` by its module (FLAG-8): a line's flag is the OR over met signals that are not discoverable. */
  readonly discoverable?: true;
}

/** Everything a signal may look at. Built by the engine from the USABLE items only (kept by vacuity, released module, not disabled). */
export interface PatternLookup {
  readonly items: readonly MeasuredItem[];
  /** The usable item with the greatest M among those matching (exact id or RegExp); ties by id. */
  item(match: string | RegExp): MeasuredItem | undefined;
  /** Every usable item matching, sorted by id. */
  all(match: RegExp): MeasuredItem[];
  readonly graph: PackageGraph | undefined;
  readonly layerLayering: LayeringResult | undefined;
  /** Number of detected frameworks/tools of this kind (`workspace`, `serverless`, `container`, `orchestrator`). */
  frameworkCount(kind: FrameworkEvidence["kind"]): number;
}

export interface Signal {
  /** Stable id, unique inside the catalog; two patterns citing the same signal share the object (subsumption compares ids). */
  readonly id: string;
  /** The independence unit: signals from the same facts share a family; independence is counted in met FAMILIES. */
  readonly family: string;
  readonly weight: 1 | 2;
  readonly required: boolean;
  /** Anti-signal: when met it contradicts the label and the label is withheld. */
  readonly anti?: boolean;
  /** Fixed catalogue text printed before `(N of M)`. No repository text, no period, no parenthesis. */
  readonly phrase: string;
  /** Anti-signals only: the fixed condition that WOULD contradict the label, printed beside the numbers so a checked-and-absent contradiction reads correctly. */
  readonly note?: string;
  /** True when the fact needs file content (not the tree or names alone). */
  readonly nonDiscoverable: boolean;
  resolve(lookup: PatternLookup): Resolution | undefined;
  test(r: Resolution): boolean;
}

/** A predicate that also carries the fixed text of its threshold, so the renderer can print the bar beside the count. */
export type Rule = ((r: Resolution) => boolean) & { readonly rule?: string };
const withRule = (rule: string, f: (r: Resolution) => boolean): Rule => Object.assign(f, { rule });

/** `n / m >= pct %` over an integer comparison (no float rounding), with a minimum population. */
export const sharePct = (pct: number, minM = 1): Rule => withRule(`at least ${pct} percent`, (r) => r.m !== undefined && r.m >= minM && r.m > 0 && r.n * 100 >= pct * r.m);
export const shareBelowPct = (pct: number, minM = 1) => (r: Resolution): boolean => r.m !== undefined && r.m >= minM && r.m > 0 && r.n * 100 < pct * r.m;
export const atLeast = (k: number): Rule => withRule(`at least ${k}`, (r) => r.n >= k);
export const atMost = (k: number): Rule => withRule(`at most ${k}`, (r) => r.n <= k);

interface ItemSignalSpec {
  id: string;
  family: string;
  weight?: 1 | 2;
  required?: boolean;
  anti?: boolean;
  phrase: string;
  note?: string;
  nonDiscoverable?: boolean;
  /** An exact item id, or a RegExp (the matching item with the greatest M is used). */
  item: string | RegExp;
  test: (r: Resolution) => boolean;
}

export function itemSignal(s: ItemSignalSpec): Signal {
  return {
    id: s.id,
    family: s.family,
    weight: s.weight ?? 1,
    required: s.required ?? false,
    ...(s.anti ? { anti: true } : {}),
    phrase: s.phrase,
    ...(s.note ? { note: s.note } : {}),
    nonDiscoverable: s.nonDiscoverable ?? true,
    resolve: (l) => {
      const it = l.item(s.item);
      return it ? { n: it.numerator, m: it.denominator, itemIds: [it.id], ...(it.discoverable ? { discoverable: true as const } : {}) } : undefined;
    },
    test: s.test,
  };
}

export const customSignal = (s: Omit<Signal, "weight" | "required" | "nonDiscoverable"> & Partial<Pick<Signal, "weight" | "required" | "nonDiscoverable">>): Signal => ({ weight: 1, required: false, nonDiscoverable: true, ...s });

/** One of several alternatives: the first candidate that passes `test`, else the candidate with the highest share (ties: first listed). */
export function bestOf(candidates: readonly (string | RegExp)[], test: (r: Resolution) => boolean): (l: PatternLookup) => Resolution | undefined {
  return (l) => {
    const found = candidates.map((c) => l.item(c)).filter((x): x is MeasuredItem => x !== undefined);
    if (found.length === 0) return undefined;
    const rs = found.map((it): Resolution => ({ n: it.numerator, m: it.denominator, itemIds: [it.id] }));
    return rs.find(test) ?? rs.reduce((a, b) => (b.n * (a.m ?? 0) > a.n * (b.m ?? 0) ? b : a));
  };
}
