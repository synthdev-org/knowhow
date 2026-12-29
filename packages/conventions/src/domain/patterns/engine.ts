// The pattern engine (plan Phase 5). A label is a deterministic compression of already-measured items and can be produced only when
// the publish rule holds; the reason it was NOT produced is always recorded. Pure and order-independent: no model, no I/O, no repository
// text (a signal sees item ids, N and M only).
//
// PUBLISH RULE (a label is published iff all hold, checked in this order; the first failing one is the recorded reason):
//   disabled           the pattern's kill switch or `CONVENTIONS_PATTERNS_ENABLED=false` forbids it
//   signal_unmeasured  a required signal's item is absent, vacuity-suppressed, disabled or from a module that is not released
//   required_unmet     a required signal is measured and fails its test
//   contradicted       an anti-signal is met, or a pattern it `contradicts` is also published
//   too_few_families   met families < minFamilies          (independence is counted in distinct families, never in met signals)
//   too_little_weight  met weight < minWeight
//   subsumed           a more specific published label cites a SUPERSET of this label's signals (nothing disappears silently)
import { MAX_PATTERN_SIGNALS } from "../caps.js";
import type { FrameworkEvidence, LayeringResult, MeasuredItem, PackageGraph } from "../dtos.js";
import type { PatternLookup, Resolution, Signal } from "./signal.js";

export interface PatternSignature {
  readonly id: string;
  /** Fixed catalogue label. */
  readonly label: string;
  readonly minFamilies: number;
  readonly minWeight: number;
  readonly signals: readonly Signal[];
  /** Less specific labels this one hides, only when its signals are a superset of theirs. */
  readonly subsumes?: readonly string[];
  /** Labels that cannot both be true: when both would publish, both are withheld. */
  readonly contradicts?: readonly string[];
}

export interface PatternContext {
  /** Items that survived vacuity suppression. Anything absent here is unmeasured, whatever the module emitted. */
  readonly items: readonly MeasuredItem[];
  /** False for an item of a module that is not `released`: such an item can never lift a label (an experimental module is hidden). */
  readonly isReleased: (itemId: string) => boolean;
  /** `CONVENTIONS_DISABLED_ITEMS` for an item id; a disabled item is unmeasured. */
  readonly isItemDisabled?: (itemId: string) => boolean;
  /** `CONVENTIONS_DISABLED_ITEMS` for `pattern:<id>` (and `pattern:*`). */
  readonly isPatternDisabled?: (patternItemId: string) => boolean;
  readonly packageGraph?: PackageGraph;
  readonly layerLayering?: LayeringResult;
  readonly frameworks?: readonly Pick<FrameworkEvidence, "kind">[];
}

export type SignalStatus = "met" | "unmet" | "unmeasured";
export type SuppressionReason = "disabled" | "signal_unmeasured" | "required_unmet" | "contradicted" | "too_few_families" | "too_little_weight" | "subsumed";

export interface SignalOutcome {
  readonly signal: Signal;
  readonly status: SignalStatus;
  readonly resolution?: Resolution;
}

export interface PatternOutcome {
  readonly pattern: PatternSignature;
  readonly status: "published" | "suppressed";
  readonly reason?: SuppressionReason;
  /** Every evaluated signal, in the signature's order. */
  readonly signals: readonly SignalOutcome[];
  readonly metFamilies: number;
  readonly metWeight: number;
}

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function makeLookup(ctx: PatternContext): PatternLookup {
  const items = [...ctx.items].filter((i) => ctx.isReleased(i.id) && !(ctx.isItemDisabled?.(i.id) ?? false)).sort((a, b) => byString(a.id, b.id));
  const all = (match: string | RegExp): MeasuredItem[] => items.filter((i) => (typeof match === "string" ? i.id === match : new RegExp(match.source, match.flags.replace(/[gy]/g, "")).test(i.id)));
  return {
    items,
    all: (m) => all(m),
    item: (m) => all(m).reduce<MeasuredItem | undefined>((best, i) => (best === undefined || i.denominator > best.denominator ? i : best), undefined), // sorted by id, so a tie keeps the first
    graph: ctx.packageGraph,
    layerLayering: ctx.layerLayering,
    frameworkCount: (kind) => (ctx.frameworks ?? []).filter((f) => f.kind === kind).length,
  };
}

function suppressionReason(p: PatternSignature, signals: readonly SignalOutcome[], metFamilies: number, metWeight: number): SuppressionReason | undefined {
  const positives = signals.filter((s) => !s.signal.anti);
  const requiredIs = (status: SignalOutcome["status"]): boolean => positives.some((s) => s.signal.required && s.status === status);
  if (requiredIs("unmeasured")) return "signal_unmeasured";
  if (requiredIs("unmet")) return "required_unmet";
  if (signals.some((s) => s.signal.anti && s.status === "met")) return "contradicted";
  if (metFamilies < p.minFamilies) return "too_few_families";
  if (metWeight < p.minWeight) return "too_little_weight";
  return undefined;
}

function evaluateOne(p: PatternSignature, lookup: PatternLookup): PatternOutcome {
  const signals: SignalOutcome[] = p.signals.slice(0, MAX_PATTERN_SIGNALS).map((signal) => {
    const resolution = signal.resolve(lookup);
    if (!resolution) return { signal, status: "unmeasured" };
    return { signal, status: signal.test(resolution) ? "met" : "unmet", resolution };
  });
  const positives = signals.filter((s) => !s.signal.anti);
  const met = positives.filter((s) => s.status === "met");
  const metFamilies = new Set(met.map((s) => s.signal.family)).size;
  const metWeight = met.reduce((n, s) => n + s.signal.weight, 0);
  const reason = suppressionReason(p, signals, metFamilies, metWeight);
  return { pattern: p, status: reason ? "suppressed" : "published", ...(reason ? { reason } : {}), signals, metFamilies, metWeight };
}

/**
 * Evaluates every signature. `enabled` is `CONVENTIONS_PATTERNS_ENABLED`: when false nothing is published, ever (every outcome is
 * `disabled`). Outcomes come back sorted by pattern id so the input order never matters.
 */
export function evaluatePatterns(signatures: readonly PatternSignature[], ctx: PatternContext, options: { enabled: boolean }): PatternOutcome[] {
  const lookup = makeLookup(ctx);
  let outcomes = [...signatures].sort((a, b) => byString(a.id, b.id)).map((p): PatternOutcome => {
    const o = evaluateOne(p, lookup);
    const off = !options.enabled || (ctx.isPatternDisabled?.(`pattern:${p.id}`) ?? false);
    return off ? { ...o, status: "suppressed", reason: "disabled" } : o;
  });
  const published = (): Map<string, PatternOutcome> => new Map(outcomes.filter((o) => o.status === "published").map((o) => [o.pattern.id, o]));
  const withdraw = (ids: ReadonlySet<string>, reason: SuppressionReason): void => {
    outcomes = outcomes.map((o) => (ids.has(o.pattern.id) ? { ...o, status: "suppressed", reason } : o));
  };
  // Contradiction: both are withheld (neither is more trustworthy than the other).
  const pub = published();
  const clash = new Set<string>();
  for (const o of pub.values()) for (const other of o.pattern.contradicts ?? []) if (pub.has(other)) (clash.add(o.pattern.id), clash.add(other));
  withdraw(clash, "contradicted");
  // Subsumption: a more specific label hides a less specific one only when it cites every one of its signals.
  const left = published();
  const hidden = new Set<string>();
  for (const o of left.values()) {
    const cited = new Set(o.pattern.signals.map((s) => s.id));
    for (const sub of o.pattern.subsumes ?? []) {
      const target = left.get(sub);
      if (target && target.pattern.signals.every((s) => cited.has(s.id))) hidden.add(sub);
    }
  }
  withdraw(hidden, "subsumed");
  return outcomes;
}

/** `{pattern, disposition}` per outcome for `conventions_pattern_labels_total` (a bounded label set). */
export const patternDispositions = (outcomes: readonly PatternOutcome[]): { pattern: string; disposition: "published" | SuppressionReason }[] =>
  outcomes.map((o) => ({ pattern: o.pattern.id, disposition: o.status === "published" ? "published" : (o.reason ?? "published") }));
