import { describe, expect, it } from "vitest";

import { FETCH_HELP, FORGET_HELP, NOTES_HELP, REMEMBER_HELP, RELATED_HELP, REF_PREFIX_RULE, SEARCH_HELP, SETUP_HELP, TOP_LEVEL_HELP, helpTextFor } from "./help-text.js";

const EXAMPLE_LINE_PATTERN = /^\s*knowhow-axi /m;

function countExampleInvocations(text: string): number {
  return text.split("\n").filter((line) => EXAMPLE_LINE_PATTERN.test(line)).length;
}

describe("help text — R10.1 (>= 2 examples + ref-prefix rule) / R10.2 (every documented flag)", () => {
  const cases: Array<[string, string]> = [
    ["knowhow-axi --help", TOP_LEVEL_HELP],
    ["knowhow-axi search --help", SEARCH_HELP],
    ["knowhow-axi fetch --help", FETCH_HELP],
    ["knowhow-axi related --help", RELATED_HELP],
  ];

  it.each(cases)("%s contains at least 2 example invocations", (_label, text) => {
    expect(countExampleInvocations(text)).toBeGreaterThanOrEqual(2);
  });

  it.each(cases)("%s contains the doc:/chunk:/prop:/entity: ref-prefix disambiguation rule", (_label, text) => {
    expect(text).toContain(REF_PREFIX_RULE);
    expect(text).toMatch(/doc:/);
    expect(text).toMatch(/chunk:/);
    expect(text).toMatch(/prop:/);
    expect(text).toMatch(/entity:/);
  });

  it.each(cases)("%s lists every documented flag from Phases 1-2", (_label, text) => {
    for (const flag of ["--full", "--full-context", "--json", "--mcp-url", "--timeout-ms"]) {
      expect(text).toContain(flag);
    }
  });

  it("related's help also documents its own --entity-type/--depth/--rel-filter flags", () => {
    expect(RELATED_HELP).toContain("--entity-type");
    expect(RELATED_HELP).toContain("--depth");
    expect(RELATED_HELP).toContain("--rel-filter");
  });
});

describe("helpTextFor", () => {
  it("looks up the matching subcommand help text", () => {
    expect(helpTextFor("search")).toBe(SEARCH_HELP);
    expect(helpTextFor("fetch")).toBe(FETCH_HELP);
    expect(helpTextFor("related")).toBe(RELATED_HELP);
    expect(helpTextFor("setup")).toBe(SETUP_HELP);
  });
});

// `setup` (Phase 4, R7.1) never talks to `mcp-server/`, so it's deliberately
// excluded from the `cases` table above (its help text has no `--mcp-url`/
// `--json`/ref-prefix content to check) — covered on its own terms here.
describe("SETUP_HELP", () => {
  it("contains at least 2 example invocations", () => {
    expect(countExampleInvocations(SETUP_HELP)).toBeGreaterThanOrEqual(2);
  });

  it("documents the --write flag", () => {
    expect(SETUP_HELP).toContain("--write");
  });
});

describe("notes commands help", () => {
  const notesCases: Array<[string, string]> = [
    ["remember", REMEMBER_HELP],
    ["forget", FORGET_HELP],
    ["notes", NOTES_HELP],
  ];

  it.each(notesCases)("%s --help has at least 2 examples and the notes flags and key env", (_n, text) => {
    expect(countExampleInvocations(text)).toBeGreaterThanOrEqual(2);
    for (const needle of ["--notes-url", "--timeout-ms", "--json", "KNOWHOW_NOTES_KEY"]) expect(text).toContain(needle);
  });

  it("remember documents every flag and the no-secrets warning", () => {
    for (const flag of ["--title", "--body", "--body-file", "--repo", "--tag", "--path", "--commit", "--no-commit", "--disputes", "--no-similar"]) {
      expect(REMEMBER_HELP).toContain(flag);
    }
    expect(REMEMBER_HELP).toMatch(/secrets/);
    expect(REMEMBER_HELP).not.toContain("shared with every teammate");
    expect(REMEMBER_HELP).toContain("private");
  });

  it("search documents --repo, and the top-level help lists the new commands", () => {
    expect(SEARCH_HELP).toContain("--repo");
    for (const c of ["remember", "forget", "notes"]) expect(TOP_LEVEL_HELP).toContain(c);
    expect(helpTextFor("remember")).toBe(REMEMBER_HELP);
    expect(helpTextFor("forget")).toBe(FORGET_HELP);
    expect(helpTextFor("notes")).toBe(NOTES_HELP);
  });
});
