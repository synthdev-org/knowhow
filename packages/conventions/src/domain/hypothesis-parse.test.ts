import { describe, expect, it } from "vitest";

import { syntheticCorpus } from "../testing/hypothesis-repo.js";
import { hypothesisHash } from "./hypothesis.js";
import { MAX_HYPOTHESES_PER_RESPONSE, parseProposal } from "./hypothesis-parse.js";
import { buildHypothesisSheet } from "./hypothesis-sheet.js";

const sheet = buildHypothesisSheet(syntheticCorpus(), []);
const role = (name: string) => sheet.roles.findIndex((r) => r.name === name);
const ext = (name: string) => sheet.externals.findIndex((r) => r.name === name);
const valid = {
  scope: { kind: "files-in-role", role: role("adapters") },
  predicate: { op: "imports-any-of", targets: [{ t: "external", i: ext("pg") }] },
  polarity: "holds",
};
const parse = (x: unknown) => parseProposal({ hypotheses: [x] }, sheet);
const reasonOf = (x: unknown) => parse(x).invalid[0]?.reason;

describe("parseProposal", () => {
  it("resolves integer references to sheet names", () => {
    const p = parseProposal({ hypotheses: [valid] }, sheet);
    expect(p.hypotheses).toEqual([{ index: 0, hypothesis: { scope: { kind: "files-in-role", role: "adapters" }, predicate: { op: "imports-any-of", targets: [{ t: "external", name: "pg" }] }, polarity: "holds" } }]);
    expect(p).toMatchObject({ invalid: [], truncated: 0 });
  });

  it("accepts the JSON text of a proposal and every operation and scope kind", () => {
    const all = [
      { scope: { kind: "packages", narrow: role("domain") }, predicate: { op: "imports-external" }, polarity: "lacks" },
      { scope: { kind: "classes-in-role", role: role("adapters") }, predicate: { op: "implements-interface-from", from: "same-package" }, polarity: "holds" },
      { scope: { kind: "interfaces-in-role", role: role("domain"), narrow: role("app") }, predicate: { op: "is-imported-only-from", roles: [role("app"), role("adapters")] }, polarity: "holds" },
      { scope: { kind: "files-in-role", role: role("domain") }, predicate: { op: "declares-symbol-kind", kind: 0 }, polarity: "holds" },
      { scope: { kind: "files-in-role", role: role("domain") }, predicate: { op: "exports-only", kind: 1 }, polarity: "lacks" },
      { scope: { kind: "files-in-role", role: role("domain") }, predicate: { op: "has-sibling-file", suffix: 0 }, polarity: "holds" },
      { scope: { kind: "files-in-role", role: role("domain") }, predicate: { op: "is-imported-by-role", role: role("app") }, polarity: "holds" },
      { scope: { kind: "files-matching-stem-suffix", stem: 0 }, predicate: { op: "extends-type-from", from: "external" }, polarity: "lacks" },
      { scope: { kind: "files-in-role", role: role("domain") }, predicate: { op: "imports-only", targets: [{ t: "role", i: role("domain") }, { t: "package", i: 0 }] }, polarity: "holds" },
    ];
    const p = parseProposal(JSON.stringify({ hypotheses: all }), sheet);
    expect(p.invalid).toEqual([]);
    expect(p.hypotheses).toHaveLength(all.length);
  });

  // The adversarial table: each is a hypothesis the model might emit; each must be dropped, none repaired.
  it.each<[string, unknown, string]>([
    ["a prose field (the v1/v2 gloss channel)", { ...valid, gloss: "Always use the barrel." }, "unknown_key"],
    ["a claim field (the v1 free-form claim)", { claim: "Every package has a barrel.", evidence: [1] }, "unknown_key"],
    ["a name where an index belongs", { ...valid, scope: { kind: "files-in-role", role: "adapters" } }, "index_out_of_range"],
    ["an invented module name", { ...valid, predicate: { op: "imports-any-of", targets: [{ t: "external", i: "evil.example.com" }] } }, "index_out_of_range"],
    ["an index past the sheet", { ...valid, scope: { kind: "files-in-role", role: 999 } }, "index_out_of_range"],
    ["a negative index", { ...valid, scope: { kind: "files-in-role", role: -1 } }, "index_out_of_range"],
    ["a fractional index", { ...valid, scope: { kind: "files-in-role", role: 0.5 } }, "index_out_of_range"],
    ["a string index", { ...valid, scope: { kind: "files-in-role", role: "0" } }, "index_out_of_range"],
    ["an unknown scope kind", { ...valid, scope: { kind: "everything" } }, "bad_scope"],
    ["an unknown operation", { ...valid, predicate: { op: "is-secure" } }, "bad_predicate"],
    ["an operation naming a function to run", { ...valid, predicate: { op: "imports-any-of; DROP", targets: [] } }, "bad_predicate"],
    ["polarity outside the enum", { ...valid, polarity: "always" }, "bad_polarity"],
    ["a missing polarity", { scope: valid.scope, predicate: valid.predicate }, "unknown_key"],
    ["an extra key inside the scope", { ...valid, scope: { kind: "files-in-role", role: 0, why: "x" } }, "unknown_key"],
    ["a role on the packages scope", { ...valid, scope: { kind: "packages", role: 0 } }, "unknown_key"],
    ["a target of an unknown type", { ...valid, predicate: { op: "imports-any-of", targets: [{ t: "url", i: 0 }] } }, "bad_target"],
    ["no targets", { ...valid, predicate: { op: "imports-any-of", targets: [] } }, "bad_target"],
    ["nine targets", { ...valid, predicate: { op: "imports-any-of", targets: Array.from({ length: 9 }, () => ({ t: "role", i: 0 })) } }, "too_many_targets"],
    ["a provenance outside the enum", { ...valid, predicate: { op: "extends-type-from", from: "anywhere" } }, "bad_predicate"],
    ["no roles for is-imported-only-from", { ...valid, predicate: { op: "is-imported-only-from", roles: [] } }, "bad_predicate"],
    ["a null entry", null, "not_object"],
    ["an array entry", [valid], "not_object"],
    ["a string entry", "imports pg", "not_object"],
  ])("drops %s", (_name, entry, reason) => {
    expect(reasonOf(entry)).toBe(reason);
    expect(parse(entry).hypotheses).toEqual([]);
  });

  it.each<[string, unknown, string]>([
    ["text that is not JSON", "Here are my hypotheses: ...", "not_json"],
    ["JSON wrapped in a code fence (not repaired)", "```json\n{\"hypotheses\":[]}\n```", "not_json"],
    ["an array at the top level", [valid], "bad_envelope"],
    ["an extra top-level key", { hypotheses: [], summary: "done" }, "bad_envelope"],
    ["no hypotheses key", { claims: [] }, "bad_envelope"],
    ["hypotheses that is not an array", { hypotheses: "none" }, "not_array"],
    ["null", null, "bad_envelope"],
  ])("fails the whole response for %s", (_name, raw, fatal) => {
    expect(parseProposal(raw, sheet)).toMatchObject({ fatal, hypotheses: [] });
  });

  it("keeps the valid hypotheses and counts the invalid ones by index and reason", () => {
    const p = parseProposal({ hypotheses: [valid, { nope: 1 }, { ...valid, polarity: "lacks" }] }, sheet);
    expect(p.hypotheses.map((h) => h.index)).toEqual([0, 2]);
    expect(p.invalid).toEqual([{ index: 1, reason: "unknown_key" }]);
  });

  it("drops a duplicate (even with targets in another order) and ignores entries past the limit", () => {
    const two = { ...valid, predicate: { op: "imports-any-of", targets: [{ t: "external", i: ext("pg") }, { t: "external", i: ext("express") }] } };
    const flipped = { ...valid, predicate: { op: "imports-any-of", targets: [{ t: "external", i: ext("express") }, { t: "external", i: ext("pg") }] } };
    expect(parseProposal({ hypotheses: [two, flipped] }, sheet).invalid).toEqual([{ index: 1, reason: "duplicate" }]);
    const many = Array.from({ length: MAX_HYPOTHESES_PER_RESPONSE + 5 }, (_, i) => ({ ...valid, scope: { kind: "files-in-role", role: i % sheet.roles.length }, polarity: i < sheet.roles.length ? "holds" : "lacks" }));
    const p = parseProposal({ hypotheses: many }, sheet);
    expect(p.hypotheses.length + p.invalid.length).toBe(MAX_HYPOTHESES_PER_RESPONSE);
    expect(p.truncated).toBe(5);
  });

  it("gives the same hypothesis hash whatever order the sheet was shown in (a seeded shuffle only changes indexes)", () => {
    const shuffled = buildHypothesisSheet(syntheticCorpus(), [], { seed: 7 });
    const i = shuffled.roles.findIndex((r) => r.name === "adapters");
    const j = shuffled.externals.findIndex((r) => r.name === "pg");
    const a = parseProposal({ hypotheses: [valid] }, sheet).hypotheses[0]!.hypothesis;
    const b = parseProposal({ hypotheses: [{ ...valid, scope: { kind: "files-in-role", role: i }, predicate: { op: "imports-any-of", targets: [{ t: "external", i: j }] } }] }, shuffled).hypotheses[0]!.hypothesis;
    expect(hypothesisHash(b)).toBe(hypothesisHash(a));
  });
});
