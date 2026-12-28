import { describe, expect, it } from "vitest";

import { FORGET_HELP, NOTES_HELP, REMEMBER_HELP } from "../domain/help-text.js";
import { parseNotesCommand } from "./notes-args.js";

const ok = (r: ReturnType<typeof parseNotesCommand>) => {
  if (r.kind !== "command") throw new Error(`expected a command, got ${JSON.stringify(r)}`);
  return r.value;
};

describe("parseNotesCommand remember", () => {
  it("--ttl-days parses to a whole number and rejects anything else", () => {
    expect((ok(parseNotesCommand("remember", ["k", "--title", "T", "--body", "B", "--ttl-days", "30"])) as { args: { ttlDays?: number } }).args.ttlDays).toBe(30);
    for (const bad of ["0", "1.5", "abc"]) expect(parseNotesCommand("remember", ["k", "--title", "T", "--body", "B", "--ttl-days", bad]).kind).toBe("error");
  });

  it("parses every flag", () => {
    const v = ok(
      parseNotesCommand("remember", [
        "payments/retry", "--title", "T", "--body", "B", "--repo", "acme/pay", "--tag", "a", "--tag", "b",
        "--path", "src/x.ts#fn", "--commit", "abc1234", "--disputes", "u/k", "--no-similar", "--json",
        "--notes-url", "https://n.example", "--mcp-url", "https://m.example", "--timeout-ms", "500",
      ]),
    );
    expect(v).toEqual({
      subcommand: "remember",
      flags: { notesUrl: "https://n.example", mcpUrl: "https://m.example", timeoutMs: "500" },
      options: { json: true },
      args: {
        key: "payments/retry", title: "T", body: { kind: "inline", text: "B" }, repo: "acme/pay", tags: ["a", "b"],
        paths: ["src/x.ts#fn"], commit: "abc1234", noCommit: false, disputes: ["u/k"], noSimilar: true,
      },
    });
  });

  it('accepts "-" as the stdin body and --body-file', () => {
    expect(ok(parseNotesCommand("remember", ["k", "--title", "T", "-"])).args).toMatchObject({ body: { kind: "stdin" } });
    expect(ok(parseNotesCommand("remember", ["k", "-", "--title", "T"])).args).toMatchObject({ body: { kind: "stdin" } });
    expect(ok(parseNotesCommand("remember", ["k", "--title", "T", "--body-file", "n.md"])).args).toMatchObject({ body: { kind: "file", path: "n.md" } });
  });

  it("an empty --body is parsed (the command reports it as validation, exit 3)", () => {
    expect(ok(parseNotesCommand("remember", ["k", "--title", "T", "--body", ""])).args).toMatchObject({ body: { kind: "inline", text: "" } });
  });

  it.each([
    ["no key", ["--title", "T", "--body", "B"]],
    ["no title", ["k", "--body", "B"]],
    ["no body source", ["k", "--title", "T"]],
    ["two body sources", ["k", "--title", "T", "--body", "B", "-"]],
    ["body and body-file", ["k", "--title", "T", "--body", "B", "--body-file", "f"]],
    ["a second positional", ["k", "extra", "--title", "T", "--body", "B"]],
    ["--commit with --no-commit", ["k", "--title", "T", "--body", "B", "--commit", "abc1234", "--no-commit"]],
    ["an invalid repo slug", ["k", "--title", "T", "--body", "B", "--repo", "Bad Repo"]],
  ])("%s is a usage error", (_n, argv) => {
    expect(parseNotesCommand("remember", argv).kind).toBe("error");
  });

  it("rejects an unknown flag (strict)", () => {
    expect(() => parseNotesCommand("remember", ["k", "--title", "T", "--body", "B", "--bogus"])).toThrow();
    expect(() => parseNotesCommand("remember", ["k", "--title", "T", "--body", "B", "--key", "x"])).toThrow();
  });

  it("--help returns the help text before any validation", () => {
    expect(parseNotesCommand("remember", ["--help"])).toEqual({ kind: "help", text: REMEMBER_HELP });
  });
});

describe("parseNotesCommand forget --all", () => {
  it("--all --confirm parses to the bulk form, with the common flags", () => {
    const v = ok(parseNotesCommand("forget", ["--all", "--confirm", "--json", "--notes-url", "https://n.example"]));
    expect(v).toMatchObject({ subcommand: "forget", args: { all: true }, options: { json: true }, flags: { notesUrl: "https://n.example" } });
    expect(v.args).not.toHaveProperty("key");
  });

  it.each([
    ["--all alone needs --confirm", ["--all"]],
    ["--confirm alone is meaningless", ["--confirm"]],
    ["a key with --confirm", ["k", "--confirm"]],
    ["a key with --all", ["k", "--all", "--confirm"]],
    ["nothing at all", []],
  ])("rejects %s", (_name, argv) => {
    const r = parseNotesCommand("forget", argv);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toMatch(/^knowhow-axi: /);
  });

  it("a single key stays the key form, and the help documents --all --confirm", () => {
    expect(ok(parseNotesCommand("forget", ["a/b"])).args).toEqual({ key: "a/b" });
    expect(FORGET_HELP).toContain("forget --all --confirm");
  });
});

describe("parseNotesCommand forget and notes", () => {
  it("forget needs exactly one key and rejects unknown flags", () => {
    expect(ok(parseNotesCommand("forget", ["a/b"])).args).toEqual({ key: "a/b" });
    expect(parseNotesCommand("forget", []).kind).toBe("error");
    expect(parseNotesCommand("forget", ["a", "b"]).kind).toBe("error");
    expect(() => parseNotesCommand("forget", ["a", "--team"])).toThrow();
    expect(parseNotesCommand("forget", ["-h"])).toEqual({ kind: "help", text: FORGET_HELP });
  });

  it("notes parses --team/--limit/--cursor and a single key", () => {
    expect(ok(parseNotesCommand("notes", [])).args).toEqual({ key: undefined, team: false, limit: undefined, cursor: undefined });
    expect(ok(parseNotesCommand("notes", ["--team", "--limit", "50", "--cursor", "c"])).args).toEqual({ key: undefined, team: true, limit: 50, cursor: "c" });
    expect(ok(parseNotesCommand("notes", ["a/b"])).args).toMatchObject({ key: "a/b" });
    expect(parseNotesCommand("notes", ["--help"])).toEqual({ kind: "help", text: NOTES_HELP });
  });

  it.each([["0"], ["101"], ["abc"], ["-1"], ["1.5"]])("--limit %s is a usage error", (limit) => {
    expect(parseNotesCommand("notes", [`--limit=${limit}`]).kind).toBe("error");
  });

  it("a key cannot be combined with listing flags, and unknown flags are rejected", () => {
    expect(parseNotesCommand("notes", ["a", "--team"]).kind).toBe("error");
    expect(parseNotesCommand("notes", ["a", "b"]).kind).toBe("error");
    expect(() => parseNotesCommand("notes", ["--title", "x"])).toThrow();
  });
});
