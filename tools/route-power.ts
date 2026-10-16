// plan-workstream-6.md Phase 1a (D9): per-route POWER TABLE for the Workstream 6
// go bars, computed from existing --json golden-set artifacts before any
// live-LLM run is spent. Pure helpers are unit-tested (route-power.test.ts);
// the CLI is manual:
//   tsx tools/route-power.ts --pair off.json,on.json [--pair a.json,b.json ...] \
//     [--queries tools/fixtures/golden-set-queries.json]
// Several --pair arguments are the D9 "two real no-LLM pairs" (a ranking-
// moving pair and a seed-only pair); per route the LARGER SD is used.
import { readFileSync } from "node:fs";

import { RuleBasedClassifier } from "@knowhow/search";

export type Route = "lookup" | "standard" | "complex";

const classifier = new RuleBasedClassifier();

/** The production route, read straight from the classifier so power-table
 * route counts cannot drift from what `Search` actually does. */
export function estimateRoute(query: string): Route {
  return classifier.classify(query).route ?? "standard";
}

export interface ArtifactQuery {
  id: string;
  ndcgAt10: number;
  reciprocalRank: number;
  route?: string;
}

export interface PairedDelta {
  id: string;
  route: Route;
  ndcgDelta: number;
  mrrDelta: number;
}

export interface PairedDiff {
  deltas: PairedDelta[];
  /** Query ids present in only one artifact; listed, never silently dropped. */
  missing: string[];
  /** Ids whose two artifacts recorded DIFFERENT routes: excluded from `deltas`
   * (a per-route SD over queries that changed route would mix populations), listed here. */
  routeMismatches: string[];
}

function isRoute(value: unknown): value is Route {
  return value === "lookup" || value === "standard" || value === "complex";
}

/** Joins two artifacts' `queries[]` by id (on minus off). Route comes from the
 * artifact when it carries one, else from `queryTextById` via estimateRoute. */
export function pairArtifacts(
  off: readonly ArtifactQuery[],
  on: readonly ArtifactQuery[],
  queryTextById: ReadonlyMap<string, string>,
): PairedDiff {
  const onById = new Map(on.map((q) => [q.id, q]));
  const offIds = new Set(off.map((q) => q.id));
  const deltas: PairedDelta[] = [];
  const missing: string[] = [];
  const routeMismatches: string[] = [];
  for (const a of off) {
    const b = onById.get(a.id);
    if (b === undefined) {
      missing.push(a.id);
      continue;
    }
    if (isRoute(a.route) && isRoute(b.route) && a.route !== b.route) {
      routeMismatches.push(a.id);
      continue;
    }
    const text = queryTextById.get(a.id);
    const route = isRoute(a.route) ? a.route : text !== undefined ? estimateRoute(text) : undefined;
    if (route === undefined) {
      throw new Error(`no route for query "${a.id}": artifact has none and the queries file does not list it`);
    }
    deltas.push({ id: a.id, route, ndcgDelta: b.ndcgAt10 - a.ndcgAt10, mrrDelta: b.reciprocalRank - a.reciprocalRank });
  }
  for (const b of on) {
    if (!offIds.has(b.id)) missing.push(b.id);
  }
  return { deltas, missing, routeMismatches };
}

/** Sample standard deviation (n - 1); 0 below two points. */
export function sampleSd(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const ss = values.reduce((a, v) => a + (v - mean) ** 2, 0);
  return Math.sqrt(ss / (values.length - 1));
}

export interface PowerRow {
  route: Route;
  n: number;
  sd: number;
  /** 95% CI half-width of the mean paired delta: 1.96 x SD / sqrt(n). */
  ciHalfWidth: number;
  /** Minimum detectable effect, 80% power / 95% two-sided: 2.8 x SD / sqrt(n). */
  mde: number;
  /** `n = (2.8 x SD / bar)^2`, rounded up, per bar. */
  nRequired: Record<string, number>;
}

export const DEFAULT_BARS = [0.01, 0.02] as const;

/** D9's power table from one or more paired diffs: per route the LARGER SD
 * across pairs, and n as the route's query count in the first pair. */
export function powerTable(diffs: readonly PairedDiff[], bars: readonly number[] = DEFAULT_BARS): PowerRow[] {
  const routes: Route[] = ["lookup", "standard", "complex"];
  return routes.map((route) => {
    const perPair = diffs.map((d) => d.deltas.filter((x) => x.route === route).map((x) => x.ndcgDelta));
    const n = perPair[0]?.length ?? 0;
    const sd = Math.max(0, ...perPair.map(sampleSd));
    const nRequired: Record<string, number> = {};
    for (const bar of bars) nRequired[String(bar)] = Math.ceil((2.8 * sd / bar) ** 2);
    return {
      route,
      n,
      sd,
      ciHalfWidth: n > 0 ? (1.96 * sd) / Math.sqrt(n) : Number.POSITIVE_INFINITY,
      mde: n > 0 ? (2.8 * sd) / Math.sqrt(n) : Number.POSITIVE_INFINITY,
      nRequired,
    };
  });
}

export function formatPowerTable(rows: readonly PowerRow[], bars: readonly number[] = DEFAULT_BARS): string {
  const head = ["route", "n", "SD", "CI half-width", "MDE", ...bars.map((b) => `n_required@${b}`)];
  const lines = rows.map((r) =>
    [r.route, r.n, r.sd.toFixed(4), r.ciHalfWidth.toFixed(4), r.mde.toFixed(4), ...bars.map((b) => r.nRequired[String(b)])].join(" | "),
  );
  return [head.join(" | "), ...lines].join("\n");
}

export function parseArgs(argv: readonly string[]): { pairs: Array<[string, string]>; queriesPath: string } {
  const pairs: Array<[string, string]> = [];
  let queriesPath = "tools/fixtures/golden-set-queries.json";
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--pair") {
      const [off, on] = value.split(",");
      if (!off || !on) throw new Error("--pair expects <off.json>,<on.json>");
      pairs.push([off, on]);
    } else if (flag === "--queries") {
      queriesPath = value;
    } else {
      throw new Error(`unrecognized argument "${flag}" (supported: --pair, --queries)`);
    }
  }
  if (pairs.length === 0) throw new Error("at least one --pair is required");
  return { pairs, queriesPath };
}

export function main(argv: readonly string[]): void {
  const { pairs, queriesPath } = parseArgs(argv);
  const fixture = JSON.parse(readFileSync(queriesPath, "utf8")) as { queries: Array<{ id: string; query: string }> };
  const text = new Map(fixture.queries.map((q) => [q.id, q.query]));
  const load = (p: string): ArtifactQuery[] => (JSON.parse(readFileSync(p, "utf8")) as { queries: ArtifactQuery[] }).queries;
  const diffs = pairs.map(([off, on]) => pairArtifacts(load(off), load(on), text));
  for (const d of diffs) {
    if (d.missing.length > 0) console.warn(`route-power: ids in only one artifact: ${d.missing.join(", ")}`);
  }
  for (const d of diffs) {
    if (d.routeMismatches.length > 0) console.warn(`route-power: excluded, route differs between arms: ${d.routeMismatches.join(", ")}`);
  }
  console.info(formatPowerTable(powerTable(diffs)));
}

if (process.argv[1]?.endsWith("route-power.ts")) {
  main(process.argv.slice(2));
}
