// The vocabulary sheet a model is shown (Propose-and-Measure): aggregate, identifier-level facts only, each name
// numbered so the model answers with integers and can never invent or smuggle an identifier. Every repository-derived
// name passes `isSheetName` (charset, length, `safeText`, sensitive-name, redaction); a name that fails is left out of
// the sheet, so it can be neither shown to the model nor measured. Order is deterministic (count, then name) and an
// optional seed shuffles each list, which is how sample runs differ.
import type { MeasuredItem } from "./dtos.js";
import { SYMBOL_KINDS, type SymbolKindName } from "./hypothesis.js";
import type { HypothesisCorpus } from "./hypothesis-corpus.js";
import { redact } from "./redaction.js";
import { safeText } from "./render-profile.js";
import { isSensitivePath } from "./sensitive-names.js";

export const MAX_SHEET_NAME_CHARS = 80;
export const MAX_SHEET_EXTERNALS = 60;
export const MAX_SHEET_ROLES = 40;
export const MAX_SHEET_PACKAGES = 80;
export const MAX_SHEET_STEMS = 40;
export const MAX_SHEET_SIBLINGS = 20;
export const MAX_SHEET_MEASURED = 40;
/** A name must be seen on at least this many files to be offered. */
export const MIN_SHEET_FILES = 3;

export interface SheetEntry {
  name: string;
  files: number;
}
export interface SheetRole extends SheetEntry {
  /** Files in this role that declare a symbol of each kind. */
  kinds: Record<SymbolKindName, number>;
}
export interface HypothesisSheet {
  roles: SheetRole[];
  packages: SheetEntry[];
  externals: SheetEntry[];
  /** Fixed content and order (`SYMBOL_KINDS`). */
  kinds: readonly SymbolKindName[];
  stems: SheetEntry[];
  siblings: SheetEntry[];
  /** Already-measured deterministic items (id, N, M), so the model does not re-propose them. */
  measured: { id: string; n: number; m: number }[];
  /** Names left out because they failed `isSheetName`. */
  droppedNames: number;
}

const NAME = /^[A-Za-z0-9._@/+:#$%~=*-]{1,80}$/;
/** A scheme-qualified name (a package.json "name" or a deno-style import of `https://host/x`) would publish a clickable link to a repo-chosen host. */
const URL_LIKE = /[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** True when a repository-derived name may enter the sheet (and therefore a prompt and a published sentence). */
export function isSheetName(name: string): boolean {
  if (!NAME.test(name) || URL_LIKE.test(name) || safeText(name, MAX_SHEET_NAME_CHARS + 1) !== name || isSensitivePath(name)) return false;
  const r = redact(name, "sheet");
  return r.status !== "skipped_too_large" && Object.keys(r.redactions).length === 0;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const ranked = <T extends SheetEntry>(xs: T[], max: number): T[] => xs.sort((a, b) => b.files - a.files || byString(a.name, b.name)).slice(0, max);

function count(values: Iterable<string>): Map<string, number> {
  const m = new Map<string, number>();
  for (const v of values) m.set(v, (m.get(v) ?? 0) + 1);
  return m;
}

export function buildHypothesisSheet(corpus: HypothesisCorpus, measured: readonly MeasuredItem[], options: { seed?: number } = {}): HypothesisSheet {
  let dropped = 0;
  const ok = (name: string): boolean => (isSheetName(name) ? true : (dropped++, false));
  const files = corpus.files.filter((f) => f.counts);

  const roleKinds = new Map<string, Record<SymbolKindName, number>>();
  for (const f of files) {
    const k = roleKinds.get(f.role) ?? Object.fromEntries(SYMBOL_KINDS.map((s) => [s, 0])) as Record<SymbolKindName, number>;
    for (const d of f.declared) k[d]++;
    roleKinds.set(f.role, k);
  }
  const roles: SheetRole[] = ranked(
    [...count(files.map((f) => f.role))].filter(([n, c]) => c >= MIN_SHEET_FILES && ok(n)).map(([name, n]) => ({ name, files: n, kinds: roleKinds.get(name)! })),
    MAX_SHEET_ROLES,
  );
  const packages = ranked(
    [...count(files.map((f) => f.unit))].map(([unit, n]) => ({ name: corpus.packageNames[unit] ?? unit, files: n })).filter((e) => ok(e.name)),
    MAX_SHEET_PACKAGES,
  );
  const externalFiles = count(files.flatMap((f) => [...new Set(f.imports.flatMap((i) => (i.kind === "external" ? [i.name] : [])))]));
  const externals = ranked([...externalFiles].filter(([n]) => ok(n)).map(([name, n]) => ({ name, files: n })), MAX_SHEET_EXTERNALS);
  const stems = ranked([...count(files.flatMap((f) => (f.suffix ? [f.suffix] : [])))].filter(([n, c]) => c >= MIN_SHEET_FILES && ok(n)).map(([name, n]) => ({ name, files: n })), MAX_SHEET_STEMS);
  const siblings = ranked([...count(files.flatMap((f) => [...new Set(f.siblings)]))].filter(([n, c]) => c >= MIN_SHEET_FILES && ok(n)).map(([name, n]) => ({ name, files: n })), MAX_SHEET_SIBLINGS);
  const items = measured
    .filter((m) => m.denominator > 0 && ok(m.id))
    .map((m) => ({ id: m.id, n: m.numerator, m: m.denominator }))
    .sort((a, b) => byString(a.id, b.id))
    .slice(0, MAX_SHEET_MEASURED);

  const sheet: HypothesisSheet = { roles, packages, externals, kinds: SYMBOL_KINDS, stems, siblings, measured: items, droppedNames: dropped };
  if (options.seed === undefined) return sheet;
  const rand = mulberry32(options.seed);
  const shuffle = <T>(xs: T[]): T[] => {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [a[i], a[j]] = [a[j]!, a[i]!];
    }
    return a;
  };
  return { ...sheet, roles: shuffle(roles), packages: shuffle(packages), externals: shuffle(externals), stems: shuffle(stems), siblings: shuffle(siblings) };
}
