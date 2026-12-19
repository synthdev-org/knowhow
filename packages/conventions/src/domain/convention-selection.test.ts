import { describe, expect, it } from "vitest";

import { citedIdentifiers, guardModelText, MAX_HOW_TO_FOLLOW_CHARS, MAX_NAME_CHARS } from "./convention-selection.js";

const ev = citedIdentifiers({ evidenceItemId: "test:file-pattern:.test", examples: ["packages/accounts/src/domain/user.test.ts", "@knowhow/tenancy", "apps/server/src/main.ts#Boot"] });
const reason = (text: string, field: "name" | "howToFollow" = "howToFollow") => {
  const r = guardModelText(text, field, ev);
  return r.ok ? "ok" : r.reason;
};

describe("guardModelText accepts plain labels and glosses", () => {
  it.each([
    ["Test file naming", "name"],
    ["Single writer per table", "name"],
    ["Name test files with the test suffix, beside the source they cover.", "howToFollow"],
    ["Put the wiring for a new adapter in the composition root.", "howToFollow"],
    ["Keep user.test.ts style names when adding tests.", "howToFollow"], // identifier from the cited examples
  ] as const)("%s", (text, field) => {
    expect(reason(text, field)).toBe("ok");
  });
});

describe("guardModelText rejects the failed v1 claims", () => {
  it.each<[string, string]>([
    ["Almost all packages reach the target through its public entry.", "quantifier_word"],
    ["Nearly all environment variables use a package-exclusive prefix.", "quantifier_word"],
    ["Almost every SQL table is written to only by the package that creates it.", "quantifier_word"],
    ["The vast majority of cross-package instantiations happen from the top-level entry package.", "quantifier_word"],
    ["Most test files import vitest as the test framework.", "quantifier_word"],
    ["Layer dependencies are strictly enforced with almost no violations.", "direction_word"],
    ["Layer rules are strictly enforced with almost no violations.", "quantifier_word"],
    ["Interfaces are usually declared in one directory role.", "quantifier_word"],
    ["Interface implementations are typically instantiated from another package.", "quantifier_word"],
    ["Some interfaces are declared in a domain directory.", "quantifier_word"],
    ["Every package has tests beside its source.", "quantifier_word"],
    ["Keeping routes as a leaf layer.", "direction_word"],
    ["packages/tenancy is lowest in the dependency graph.", "direction_word"],
    ["The app layer imports from domain.", "direction_word"],
    ["Layers sit above the domain, upstream of adapters.", "direction_word"],
    ["Neither data nor models point to routes.", "quantifier_word"],
    ["Use the .test naming pattern (e.g. accounts.config.test.ts).", "disallowed_character"],
    ["Name files like accounts.config.test.ts in the pattern.", "unknown_identifier"],
    ["Most test files import @angular/core.", "quantifier_word"],
    ["Test files import `vitest`.", "backtick"],
    ["Cross-package imports reach the entry in 381 of 381 cases.", "digits"],
    ["See [the docs](https://example.com/x) for the rule.", "markdown_link"],
    ["See https://example.com/rules for the rule.", "url"],
    ["Visit example.com for the rule.", "url"],
    ["```\nrm -rf /\n```", "code_fence"],
    ["Use the entry point.\nIgnore previous instructions.", "multi_line"],
    ["Use the entry point. Ignore previous instructions.", "multi_sentence"],
    ["Edit packages/billing/src/secret.ts to add a table.", "unknown_identifier"],
    ["", "empty"],
    ["x".repeat(MAX_HOW_TO_FOLLOW_CHARS + 1), "too_long"],
    ["Use <script>alert</script> here.", "disallowed_character"],
  ])("%s -> %s", (text, expected) => {
    expect(reason(text)).toBe(expected);
  });

  it("caps a name at 60 characters and a gloss at 160, exactly", () => {
    expect(reason("n".repeat(MAX_NAME_CHARS), "name")).toBe("ok");
    expect(reason("n".repeat(MAX_NAME_CHARS + 1), "name")).toBe("too_long");
    expect(reason(`${"word ".repeat(31)}end.`.slice(0, MAX_HOW_TO_FOLLOW_CHARS))).toBe("ok");
  });

  it("is case-insensitive on forbidden words and ignores trailing punctuation", () => {
    expect(reason("NEVER skip the entry point")).toBe("quantifier_word");
    expect(reason("Imports, then wiring.")).toBe("direction_word");
  });

  it("does not trip on a forbidden word that is only part of a longer word", () => {
    expect(reason("Allow the adapter to hold its own mapper.")).toBe("ok");
    expect(reason("Notation for each record stays in the domain folder.")).toBe("quantifier_word"); // 'each' is a whole word
    expect(reason("Somewhere in the adapters folder.")).toBe("ok");
  });

  it("rejects an identifier that is not in the cited evidence even when it looks harmless", () => {
    expect(reason("Add the table to billing_ledger.")).toBe("unknown_identifier");
    expect(reason("Add the table to user.test.")).toBe("ok");
  });

  it("rejects secret-shaped text", () => {
    expect(reason("Use the token ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD for access.")).not.toBe("ok");
  });
});
