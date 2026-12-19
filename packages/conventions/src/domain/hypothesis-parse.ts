// Strict parser for a model's proposal (Propose-and-Measure). The wire format has NO prose field: scopes, predicates
// and polarity are enums, and every reference is an integer index into the sheet the model was shown, so nothing a
// model returns is ever copied into a hypothesis as a string. An unknown key, a wrong type, an out-of-range index or a
// value outside an enum drops that ONE hypothesis (counted by reason, never repaired); a malformed envelope fails the
// whole response. Pure.
//
//   {"hypotheses":[{"scope":{"kind":"files-in-role","role":3,"narrow":2},
//                   "predicate":{"op":"imports-any-of","targets":[{"t":"external","i":4}]},
//                   "polarity":"lacks"}]}
import { canonicalHypothesis, hypothesisHash, POLARITIES, PREDICATE_OPS, PROVENANCES, REF_TYPES, SCOPE_KINDS, type Hypothesis, type HypothesisPredicate, type HypothesisScope, type PredicateOp, type TargetRef } from "./hypothesis.js";
import type { HypothesisSheet } from "./hypothesis-sheet.js";

export const MAX_HYPOTHESES_PER_RESPONSE = 20;
export const MAX_TARGETS = 8;
export const MAX_ROLES_IN_ONLY_FROM = 4;

export type ParseReason = "not_object" | "unknown_key" | "bad_scope" | "bad_predicate" | "bad_polarity" | "index_out_of_range" | "bad_target" | "too_many_targets" | "duplicate";
export type EnvelopeReason = "not_json" | "bad_envelope" | "not_array";

export interface ParsedProposal {
  hypotheses: { index: number; hypothesis: Hypothesis }[];
  invalid: { index: number; reason: ParseReason }[];
  /** Entries beyond `MAX_HYPOTHESES_PER_RESPONSE`, ignored. */
  truncated: number;
  fatal?: EnvelopeReason;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const sameKeys = (o: Rec, allowed: readonly string[], required: readonly string[]): boolean => Object.keys(o).every((k) => allowed.includes(k)) && required.every((k) => k in o);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

class Drop extends Error {
  constructor(readonly reason: ParseReason) {
    super(reason);
  }
}
const drop = (reason: ParseReason): never => {
  throw new Drop(reason);
};
const at = <T>(list: readonly T[], i: unknown): T => {
  if (!isInt(i)) return drop("index_out_of_range");
  const v = list[i];
  return v === undefined ? drop("index_out_of_range") : v;
};

function parseScope(raw: unknown, sheet: HypothesisSheet): HypothesisScope {
  if (!isRec(raw) || typeof raw.kind !== "string" || !(SCOPE_KINDS as readonly string[]).includes(raw.kind)) return drop("bad_scope");
  const kind = raw.kind as HypothesisScope["kind"];
  const narrow = (): string | undefined => ("narrow" in raw ? at(sheet.roles, raw.narrow).name : undefined);
  let scope: HypothesisScope;
  if (kind === "packages") {
    if (!sameKeys(raw, ["kind", "narrow"], ["kind"])) return drop("unknown_key");
    scope = { kind };
  } else if (kind === "files-matching-stem-suffix") {
    if (!sameKeys(raw, ["kind", "stem", "narrow"], ["kind", "stem"])) return drop("unknown_key");
    scope = { kind, stem: at(sheet.stems, raw.stem).name };
  } else {
    if (!sameKeys(raw, ["kind", "role", "narrow"], ["kind", "role"])) return drop("unknown_key");
    scope = { kind, role: at(sheet.roles, raw.role).name };
  }
  const n = narrow();
  return n === undefined ? scope : { ...scope, narrowRole: n };
}

function parseTargets(raw: unknown, sheet: HypothesisSheet): TargetRef[] {
  if (!Array.isArray(raw) || raw.length === 0) return drop("bad_target");
  if (raw.length > MAX_TARGETS) return drop("too_many_targets");
  return raw.map((t): TargetRef => {
    if (!isRec(t) || !sameKeys(t, ["t", "i"], ["t", "i"]) || typeof t.t !== "string" || !(REF_TYPES as readonly string[]).includes(t.t)) return drop("bad_target");
    const type = t.t as TargetRef["t"];
    return { t: type, name: at(type === "external" ? sheet.externals : type === "package" ? sheet.packages : sheet.roles, t.i).name };
  });
}

function parsePredicate(raw: unknown, sheet: HypothesisSheet): HypothesisPredicate {
  if (!isRec(raw) || typeof raw.op !== "string" || !(PREDICATE_OPS as readonly string[]).includes(raw.op)) return drop("bad_predicate");
  const op = raw.op as PredicateOp;
  switch (op) {
    case "imports-any-of":
    case "imports-only":
      return sameKeys(raw, ["op", "targets"], ["op", "targets"]) ? { op, targets: parseTargets(raw.targets, sheet) } : drop("unknown_key");
    case "imports-external":
      return sameKeys(raw, ["op"], ["op"]) ? { op } : drop("unknown_key");
    case "extends-type-from":
    case "implements-interface-from":
      if (!sameKeys(raw, ["op", "from"], ["op", "from"])) return drop("unknown_key");
      return typeof raw.from === "string" && (PROVENANCES as readonly string[]).includes(raw.from) ? { op, from: raw.from as (typeof PROVENANCES)[number] } : drop("bad_predicate");
    case "declares-symbol-kind":
    case "exports-only":
      return sameKeys(raw, ["op", "kind"], ["op", "kind"]) ? { op, kind: at(sheet.kinds, raw.kind) } : drop("unknown_key");
    case "has-sibling-file":
      return sameKeys(raw, ["op", "suffix"], ["op", "suffix"]) ? { op, suffix: at(sheet.siblings, raw.suffix).name } : drop("unknown_key");
    case "is-imported-by-role":
      return sameKeys(raw, ["op", "role"], ["op", "role"]) ? { op, role: at(sheet.roles, raw.role).name } : drop("unknown_key");
    case "is-imported-only-from": {
      if (!sameKeys(raw, ["op", "roles"], ["op", "roles"])) return drop("unknown_key");
      if (!Array.isArray(raw.roles) || raw.roles.length === 0 || raw.roles.length > MAX_ROLES_IN_ONLY_FROM) return drop("bad_predicate");
      return { op, roles: raw.roles.map((i) => at(sheet.roles, i).name) };
    }
  }
}

/** `raw` is the model output: JSON text or an already-parsed value. */
export function parseProposal(raw: unknown, sheet: HypothesisSheet): ParsedProposal {
  const empty = (fatal: EnvelopeReason): ParsedProposal => ({ hypotheses: [], invalid: [], truncated: 0, fatal });
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return empty("not_json");
    }
  }
  if (!isRec(value) || !sameKeys(value, ["hypotheses"], ["hypotheses"])) return empty("bad_envelope");
  if (!Array.isArray(value.hypotheses)) return empty("not_array");
  const entries = value.hypotheses.slice(0, MAX_HYPOTHESES_PER_RESPONSE);
  const out: ParsedProposal = { hypotheses: [], invalid: [], truncated: value.hypotheses.length - entries.length };
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    try {
      if (!isRec(entry)) return drop("not_object");
      if (!sameKeys(entry, ["scope", "predicate", "polarity"], ["scope", "predicate", "polarity"])) return drop("unknown_key");
      if (typeof entry.polarity !== "string" || !(POLARITIES as readonly string[]).includes(entry.polarity)) return drop("bad_polarity");
      const h = canonicalHypothesis({ scope: parseScope(entry.scope, sheet), predicate: parsePredicate(entry.predicate, sheet), polarity: entry.polarity as Hypothesis["polarity"] });
      const hash = hypothesisHash(h);
      if (seen.has(hash)) return drop("duplicate");
      seen.add(hash);
      out.hypotheses.push({ index, hypothesis: h });
    } catch (e) {
      if (!(e instanceof Drop)) throw e;
      out.invalid.push({ index, reason: e.reason });
    }
  });
  return out;
}
