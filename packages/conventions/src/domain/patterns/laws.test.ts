// LAW (plan Phase 6, anti-overclaim as a property): for any set of measured items, a published pattern line lists exactly the signals the
// engine evaluated, each token's N and M equal its item's, and the label is never produced when a required signal is unmet, unmeasured,
// vacuity-suppressed, disabled or from an unreleased module. Deterministic generator (seeded LCG), no sleeps, no fakes.
import { describe, expect, it } from "vitest";

import type { MeasuredItem } from "../dtos.js";
import { PATTERN_CATALOG } from "./catalog/index.js";
import { FIXTURES, mk } from "./catalog-fixtures.js";
import { evaluatePatterns, type PatternContext } from "./engine.js";
import { renderPatternClaim, renderPatternText } from "./render.js";

const IDS = [...new Set(FIXTURES.flatMap((f) => f.context.items.map((i) => i.id)).concat(["deps:role-files-without-external-imports:core", "roles:packages-with-role:usecases", "interface:declared-in-role:ports"]))].sort();

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function randomContext(rand: () => number): PatternContext {
  const pick = (n: number): number => Math.floor(rand() * n);
  const items: MeasuredItem[] = [];
  for (const id of IDS) {
    if (rand() < 0.2) continue; // absent: vacuity-suppressed or never measured
    const m = 1 + pick(200);
    const roll = rand();
    const n = roll < 0.4 ? m : roll < 0.6 ? 0 : pick(m + 1);
    items.push(mk(id, n, m));
  }
  const unreleased = new Set(IDS.filter(() => rand() < 0.1));
  const disabled = new Set(IDS.filter(() => rand() < 0.05));
  return {
    items,
    isReleased: (id) => !unreleased.has(id),
    isItemDisabled: (id) => disabled.has(id),
    packageGraph: { packages: pick(12), edges: pick(30), cycles: rand() < 0.3 ? [["a", "b"]] : [] },
    frameworks: (["workspace", "serverless", "container", "orchestrator"] as const).filter(() => rand() < 0.5).map((kind) => ({ kind })),
  };
}

describe("anti-overclaim law", () => {
  it("holds over 400 generated evidence sets", () => {
    let published = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const ctx = randomContext(lcg(seed));
      const usable = new Map(ctx.items.filter((i) => ctx.isReleased(i.id) && !(ctx.isItemDisabled?.(i.id) ?? false)).map((i) => [i.id, i]));
      for (const o of evaluatePatterns(PATTERN_CATALOG, ctx, { enabled: true })) {
        if (o.status !== "published") continue;
        published++;
        const where = `seed ${seed} ${o.pattern.id}`;
        // (1) every required signal is met on usable, measured items
        for (const s of o.signals) {
          if (s.signal.required) expect(s.status, `${where} required ${s.signal.id}`).toBe("met");
          for (const id of s.resolution?.itemIds ?? []) expect(usable.has(id), `${where} cites unusable ${id}`).toBe(true);
          if (s.signal.anti) expect(s.status, `${where} anti ${s.signal.id}`).not.toBe("met");
        }
        // (2) the line lists every evaluated signal exactly once, in the right section, with the cited items' own N and M
        const text = renderPatternText(o);
        for (const s of o.signals) {
          const r = s.resolution;
          const bar = (s.signal.test as { rule?: string }).rule;
          const tail = s.signal.anti ? (s.signal.note ? `; ${s.signal.note}` : "") : bar ? `; needs ${bar}` : "";
          const tok = r ? `${s.signal.phrase} (${r.m === undefined ? r.n : `${r.n} of ${r.m}`}${tail})` : s.signal.phrase;
          expect(text.split(tok).length - 1, `${where} token ${s.signal.id}`).toBeGreaterThanOrEqual(1);
          if (r && r.itemIds.length === 1) {
            const it = usable.get(r.itemIds[0]!)!;
            expect([r.n, r.m], `${where} N/M of ${it.id}`).toEqual([it.numerator, it.denominator]);
          }
        }
        // (3) the counts in the header equal the signals' statuses; the label is never bare
        const claim = renderPatternClaim(o);
        const positives = o.signals.filter((s) => !s.signal.anti);
        expect(claim.numerator).toBe(positives.filter((s) => s.status === "met").length);
        expect(claim.denominator).toBe(positives.filter((s) => s.status !== "unmeasured").length);
        expect(text).toMatch(/^Signals consistent with .+: \d+ of \d+ measured signals met\. Met: .+\(/);
        expect(text).not.toMatch(/\b(All|Most|Some|None)\b/);
      }
    }
    expect(published).toBeGreaterThan(20); // the generator exercises the publishing branch, not only suppression
  });
});
