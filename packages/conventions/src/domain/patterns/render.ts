// Renders a published pattern as ONE fixed-template sentence (plan Phase 5, "Anti-overclaim rule"). The only text is the catalogue label,
// the fixed signal phrases, the fixed threshold text (`needs at least 70 percent`) printed beside each count so a met or unmet line is never read as contradictory, and numbers copied from the cited items: no model, no repository string, no quantifier word, so nothing can round up.
//   Signals consistent with <Label>: <k> of <n> measured signals met. Met: <phrase> (<N> of <M>); .... Not met: .... Not measured: <phrase>; ....
// A met anti-signal never reaches here (the label is withheld); an anti-signal that was checked and not triggered is listed under "Contradiction checks passed".
import { MAX_PATTERN_SIGNALS } from "../caps.js";
import { rankClaims } from "../claim-informativeness.js";
import type { RenderedClaim } from "../render-claim.js";
import { safeText } from "../render-profile.js";
import type { PatternOutcome, SignalOutcome } from "./engine.js";

export const PATTERN_KIND = "architecture-pattern";
export const PATTERN_TITLE = "Architecture pattern signals";
/** The section header the profile prints above the pattern lines (anti-overclaim rule (f)). */
export const PATTERN_SECTION_HEADER = "Architecture pattern signals [derived from the measured conventions; a label compresses its listed signals and asserts nothing beyond them]";
export const MAX_PATTERN_LABELS = 3;

const token = (s: SignalOutcome): string => {
  const r = s.resolution ?? { n: 0, m: undefined, itemIds: [] };
  const bar = (s.signal.test as { rule?: string }).rule;
  const tail = s.signal.anti ? (s.signal.note ? `; ${s.signal.note}` : "") : bar ? `; needs ${bar}` : "";
  return `${s.signal.phrase} (${r.m === undefined ? r.n : `${r.n} of ${r.m}`}${tail})`;
};

/** The sentence for a published outcome; throws on a suppressed one (a bare or unjustified label must be impossible to render). */
export function renderPatternText(o: PatternOutcome): string {
  if (o.status !== "published") throw new Error(`pattern '${o.pattern.id}' is not published (${o.reason ?? "unknown"}) and cannot be rendered`);
  const positives = o.signals.filter((s) => !s.signal.anti);
  const group = (status: SignalOutcome["status"]): SignalOutcome[] => positives.filter((s) => s.status === status);
  const met = group("met");
  const measured = met.length + group("unmet").length;
  const parts = [`Signals consistent with ${o.pattern.label}: ${met.length} of ${measured} measured signals met.`, `Met: ${met.map(token).join("; ")}.`];
  const unmet = group("unmet");
  if (unmet.length > 0) parts.push(`Not met: ${unmet.map(token).join("; ")}.`);
  const absent = o.signals.filter((s) => s.signal.anti && s.status === "unmet");
  if (absent.length > 0) parts.push(`Contradiction checks passed: ${absent.map(token).join("; ")}.`);
  const unmeasured = o.signals.filter((s) => s.status === "unmeasured");
  if (unmeasured.length > 0) parts.push(`Not measured: ${unmeasured.map((s) => s.signal.phrase).join("; ")}.`);
  return parts.join(" ");
}

/** `RenderedClaim` for a published outcome (plan "Claim shape"): numerator = met signals, denominator = measured signals, examples = cited item ids. */
export function renderPatternClaim(o: PatternOutcome): RenderedClaim {
  const text = renderPatternText(o);
  const met = o.signals.filter((s) => !s.signal.anti && s.status === "met");
  const measured = o.signals.filter((s) => !s.signal.anti && s.status !== "unmeasured").length;
  const ms = met.map((s) => s.resolution?.m).filter((m): m is number => m !== undefined).sort((a, b) => a - b);
  const cited = [...new Set(met.flatMap((s) => s.resolution?.itemIds ?? []))].sort();
  return {
    id: `claim:pattern:${o.pattern.id}`,
    evidenceItemId: `pattern:${o.pattern.id}`,
    kind: PATTERN_KIND,
    text,
    quantifier: "pattern",
    numerator: met.length,
    denominator: measured,
    examples: cited.slice(0, MAX_PATTERN_SIGNALS).map((x) => safeText(x, 200)),
    exampleKind: "satisfying",
    nonDiscoverable: met.some((s) => s.signal.nonDiscoverable && s.resolution?.discoverable !== true),
    mass: ms.length > 0 ? ms[Math.floor((ms.length - 1) / 2)] : 1,
  };
}

/** The published labels as claims, ranked by the existing informativeness score (discoverable-only labels last), at most three. */
export function selectPatternClaims(outcomes: readonly PatternOutcome[]): RenderedClaim[] {
  return rankClaims(outcomes.filter((o) => o.status === "published").map(renderPatternClaim)).slice(0, MAX_PATTERN_LABELS);
}

/** The one summary line when at least one label is published ("" otherwise). Never a bare label. */
export function patternSummaryLine(outcomes: readonly PatternOutcome[], claims: readonly RenderedClaim[] = selectPatternClaims(outcomes)): string {
  const label = new Map<string, string>(outcomes.map((o) => [`claim:pattern:${o.pattern.id}`, o.pattern.label]));
  const parts = claims.map((c) => `${label.get(c.id)} (${c.numerator} of ${c.denominator} signals met; see Evidence)`);
  return parts.length === 0 ? "" : `Architecture signals: ${parts.join("; ")}.`;
}
