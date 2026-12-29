import { describe, expect, it } from "vitest";

import { parseProposalsCommand } from "./proposals-args.js";

const proposals = (...a: string[]) => parseProposalsCommand("proposals", a);

describe("proposals argv", () => {
  it("defaults to list", () => {
    expect(proposals()).toMatchObject({ kind: "command", value: { args: { action: "list" } } });
  });

  it("has no bulk accept: --all is an unknown flag and an id is required", () => {
    expect(() => proposals("accept", "--all")).toThrow();
    expect(proposals("accept")).toMatchObject({ kind: "error" });
    expect(proposals("accept", "all")).toMatchObject({ kind: "error" });
    expect(proposals("accept", "aaaaaaaa", "bbbbbbbb")).toMatchObject({ kind: "error" });
  });

  it("accept has no --yes or other bypass flag and validates --ttl-days", () => {
    expect(() => proposals("accept", "0a1b2c3d", "--yes")).toThrow();
    expect(() => proposals("accept", "0a1b2c3d", "--force")).toThrow();
    expect(proposals("accept", "0a1b2c3d", "--ttl-days", "7")).toMatchObject({ value: { args: { ttlDays: 7 } } });
    expect(proposals("accept", "0a1b2c3d", "--ttl-days", "0")).toMatchObject({ kind: "error" });
  });

  it("propose needs a title and exactly one body source", () => {
    expect(parseProposalsCommand("propose", ["--body", "x"])).toMatchObject({ kind: "error" });
    expect(parseProposalsCommand("propose", ["--title", "t"])).toMatchObject({ kind: "error" });
    expect(parseProposalsCommand("propose", ["--title", "t", "--body", "b", "-"])).toMatchObject({ kind: "error" });
    expect(parseProposalsCommand("propose", ["--title", "t", "-"])).toMatchObject({ kind: "command", value: { args: { body: { kind: "stdin" } } } });
    expect(parseProposalsCommand("propose", ["--title", "t", "--body", "b", "--repo", "Bad Repo"])).toMatchObject({ kind: "error" });
  });
});
