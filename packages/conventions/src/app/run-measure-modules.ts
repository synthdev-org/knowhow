// Runs the measure modules and assembles the bounded, deterministic item list (plan-conventions-pattern-catalog.md Phase 1,
// deliverable 5). Three guarantees live here and nowhere else:
//   1. ISOLATION: a module that throws, returns garbage or returns 10,000 items is logged (`conventions.module_failed`) and bounded;
//      the stage continues and the profile is never failed by a module.
//   2. PER-MODULE QUOTAS: each module (and each legacy extractor group) is cut to its own quota, so one family overflowing can never
//      drop another family. The old single `sort by id, slice(0, 300)` cut dropped every late id (`package:*`, `role:*`, `test:*`) first.
//   3. THE KILL SWITCH: `CONVENTIONS_DISABLED_ITEMS` ids or `prefix*` are removed before quotas, for legacy and registered items alike.
// Pure over its inputs apart from the log and metrics sinks; the module `measure` calls are synchronous and cannot be interrupted by the
// stage timeout, which is why every module is bounded by `maxItems` and by the caps `shared.ts` applies to what it scans.
import { MAX_ITEMS_PER_MODULE } from "../domain/caps.js";
import type { MeasuredItem } from "../domain/dtos.js";
import type { MeasureContext, MeasureModule } from "../domain/measure/module.js";
import { MAX_EXAMPLES } from "../domain/measure/shared.js";
import type { ConventionsMetrics, StructuredLog } from "../domain/ports.js";

export interface MeasureGroup {
  /** A module id, or `legacy-<extractor>` for the built-in extractors. Also the metrics `family` label. */
  id: string;
  items: MeasuredItem[];
}

export type ItemDisposition = "kept" | "disabled" | "over_quota" | "invalid" | "duplicate" | "module_failed" | "no_input";

const MAX_ID_CHARS = 300;
const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** `CONVENTIONS_DISABLED_ITEMS` matching: an exact id, or `prefix*` (a trailing star only). */
export function isDisabledItem(id: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => (p.endsWith("*") ? id.startsWith(p.slice(0, -1)) : id === p));
}

/** Counts items per (family, disposition) and reports them once, so a metrics sink sees a bounded label set (families are the registry's). */
export class ItemTally {
  private readonly counts = new Map<string, number>();
  add(family: string, disposition: ItemDisposition, n = 1): void {
    if (n > 0) this.counts.set(`${family}\0${disposition}`, (this.counts.get(`${family}\0${disposition}`) ?? 0) + n);
  }
  flush(metrics: ConventionsMetrics): void {
    for (const [key, n] of [...this.counts].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const [family, disposition] = key.split("\0") as [string, string];
      metrics.count("conventions_items_total", { family, disposition }, n);
    }
  }
}

/** A hostile or buggy item is dropped, never repaired: a number outside 0..M or an unusable id means the module's own claim is wrong. */
function sanitize(raw: unknown): MeasuredItem | "empty" | "invalid" {
  if (!raw || typeof raw !== "object") return "invalid";
  const m = raw as Partial<MeasuredItem>;
  if (typeof m.id !== "string" || m.id === "" || m.id.length > MAX_ID_CHARS || typeof m.label !== "string") return "invalid";
  const { numerator: n, denominator: d } = m;
  if (typeof n !== "number" || typeof d !== "number" || !Number.isInteger(n) || !Number.isInteger(d)) return "invalid";
  if (d === 0 && n === 0) return "empty"; // "0 of 0" supports no claim at all (the same rule the legacy extractors always had)
  if (d < 1 || n < 0 || n > d) return "invalid";
  const examples = Array.isArray(m.examples) ? m.examples.filter((e): e is string => typeof e === "string").slice(0, MAX_EXAMPLES) : [];
  return { id: m.id, label: m.label, numerator: n, denominator: d, examples, ...(m.discoverable === true ? { discoverable: true as const } : {}) };
}

/** Sanitize, drop disabled, sort by id, cut to the quota. The one place an item list becomes a group. */
export function toGroup(id: string, raw: readonly unknown[], quota: number, disabled: readonly string[], tally: ItemTally): MeasureGroup {
  const items: MeasuredItem[] = [];
  for (const r of raw) {
    const s = sanitize(r);
    if (s === "empty") continue;
    if (s === "invalid") tally.add(id, "invalid");
    else if (isDisabledItem(s.id, disabled)) tally.add(id, "disabled");
    else items.push(s);
  }
  items.sort(byId);
  const cap = Math.max(0, Math.floor(quota));
  tally.add(id, "over_quota", Math.max(0, items.length - cap));
  return { id, items: items.slice(0, cap) };
}

/**
 * Modules in dependency order (`needs` first), ties by id; a module naming an unknown module or sitting on a cycle is returned in
 * `unorderable` (never run). Deterministic whatever order `modules` arrives in.
 */
export function orderModules(modules: readonly MeasureModule[]): { ordered: MeasureModule[]; unorderable: MeasureModule[] } {
  const pending = [...modules].sort(byId);
  const done = new Set<string>();
  const ordered: MeasureModule[] = [];
  for (let progressed = true; progressed && pending.length > 0; ) {
    progressed = false;
    for (let i = 0; i < pending.length; i++) {
      const m = pending[i]!;
      if ((m.needs ?? []).every((n) => done.has(n))) {
        ordered.push(m);
        done.add(m.id);
        pending.splice(i, 1);
        progressed = true;
        break; // restart from the smallest id so ties stay by id
      }
    }
  }
  return { ordered, unorderable: pending };
}

export interface RunMeasureModulesInput {
  modules: readonly MeasureModule[];
  ctx: Omit<MeasureContext, "earlier">;
  includeExperimental: boolean;
  disabledItems: readonly string[];
  log: StructuredLog;
  /** For log lines only (never content). */
  scope: { repo: string; branch: string };
  tally: ItemTally;
}

/** Runs every runnable module once and returns one group each. Never throws because of a module. */
export function runMeasureModules(input: RunMeasureModulesInput): MeasureGroup[] {
  const { log, scope, tally } = input;
  const { ordered, unorderable } = orderModules(input.modules);
  for (const m of unorderable) {
    tally.add(m.id, "module_failed");
    log.event("conventions.module_failed", { ...scope, module: m.id, error: "UnorderableModule" });
  }
  const groups: MeasureGroup[] = [];
  const produced = new Map<string, readonly MeasuredItem[]>();
  for (const m of ordered) {
    if (m.status === "experimental" && !input.includeExperimental) continue;
    const missingNeed = (m.needs ?? []).some((n) => !produced.has(n));
    const hasInput = m.languages.length === 0 || input.ctx.view.files.some((f) => m.languages.includes(f.language));
    if (missingNeed || !hasInput) {
      tally.add(m.id, "no_input");
      log.event("conventions.measure_module", { ...scope, module: m.id, outcome: "no_input", seconds: 0, items: 0 });
      continue;
    }
    const started = performance.now();
    try {
      const earlier = new Map((m.needs ?? []).map((n) => [n, produced.get(n)!] as const));
      const raw = m.measure({ ...input.ctx, earlier });
      if (!Array.isArray(raw)) throw new TypeError("measure did not return an array");
      const group = toGroup(m.id, raw, Math.min(m.maxItems, MAX_ITEMS_PER_MODULE), input.disabledItems, tally);
      produced.set(m.id, group.items);
      groups.push(group);
      log.event("conventions.measure_module", { ...scope, module: m.id, outcome: "ok", seconds: Math.round((performance.now() - started)) / 1000, items: group.items.length });
    } catch (error) {
      tally.add(m.id, "module_failed");
      log.event("conventions.module_failed", { ...scope, module: m.id, error: error instanceof Error ? error.name : "unknown" }); // the class name only: a message could carry file content
    }
  }
  return groups;
}

/**
 * The final list: duplicates removed (the first group to emit an id keeps it, groups in the order given), then trimmed to `globalMax` by
 * repeatedly taking the LAST id of the largest group (ties: the later group id), so no module is wiped out by another's size; sorted by id.
 */
export function combineGroups(groups: readonly MeasureGroup[], globalMax: number, tally: ItemTally): MeasuredItem[] {
  const seen = new Set<string>();
  const work = groups.map((g) => ({
    id: g.id,
    items: g.items.filter((i) => {
      if (seen.has(i.id)) {
        tally.add(g.id, "duplicate");
        return false;
      }
      seen.add(i.id);
      return true;
    }),
  }));
  let total = work.reduce((n, g) => n + g.items.length, 0);
  while (total > globalMax) {
    const largest = work.reduce((best, g) => (g.items.length > best.items.length || (g.items.length === best.items.length && g.id > best.id) ? g : best));
    largest.items.pop();
    tally.add(largest.id, "over_quota");
    total--;
  }
  for (const g of work) tally.add(g.id, "kept", g.items.length);
  return work.flatMap((g) => g.items).sort(byId);
}
