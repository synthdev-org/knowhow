import { describe, expect, it } from "vitest";

import { allowedRootsFor, loadCodeRootsConfig, parseCodeRoots } from "../config/code-roots.config.js";

describe("parseCodeRoots", () => {
  it("is empty when unset or blank (no tenant can add local code sources)", () => {
    expect(parseCodeRoots(undefined).size).toBe(0);
    expect(parseCodeRoots("  ").size).toBe(0);
  });

  it("reads a per-tenant map and drops trailing slashes and duplicates", () => {
    const roots = parseCodeRoots('{"t1":["/srv/a/","/srv/a","/srv/b"],"t2":["/srv/c"]}');
    expect(roots.get("t1")).toEqual(["/srv/a", "/srv/b"]);
    expect(allowedRootsFor(roots)("t2")).toEqual(["/srv/c"]);
    expect(allowedRootsFor(roots)("unknown")).toEqual([]);
  });

  it("allows nested roots within one tenant", () => {
    expect(parseCodeRoots('{"t1":["/srv/a","/srv/a/inner"]}').get("t1")).toHaveLength(2);
  });

  it.each([
    ["identical roots", '{"t1":["/srv/a"],"t2":["/srv/a"]}'],
    ["a root nested in another tenant's", '{"t1":["/srv/a"],"t2":["/srv/a/b"]}'],
    ["a root containing another tenant's", '{"t1":["/srv/a/b"],"t2":["/srv/a"]}'],
    ["trailing-slash aliases", '{"t1":["/srv/a/"],"t2":["/srv/a"]}'],
  ])("rejects %s across tenants (S3)", (_label, raw) => {
    expect(() => parseCodeRoots(raw)).toThrow(/overlap/);
  });

  it("does not mistake a sibling prefix for overlap", () => {
    expect(() => parseCodeRoots('{"t1":["/srv/repos"],"t2":["/srv/repos2"]}')).not.toThrow();
  });

  it("rejects roots that alias one directory after canonicalisation", () => {
    const canonical = (p: string) => (p === "/link" ? "/srv/a" : p);
    expect(() => parseCodeRoots('{"t1":["/srv/a"],"t2":["/link"]}', canonical)).toThrow(/overlap/);
  });

  it.each([
    ["invalid JSON", "{nope"],
    ["an array", "[]"],
    ["a non-array value", '{"t1":"/srv/a"}'],
    ["an empty list", '{"t1":[]}'],
    ["a relative path", '{"t1":["srv/a"]}'],
    ["a non-string", '{"t1":[5]}'],
    ["a NUL byte", '{"t1":["/srv/a\\u0000"]}'],
    ["a .. segment", '{"t1":["/srv/a/../b"]}'],
    ["the filesystem root", '{"t1":["/"]}'],
    ["an empty tenant id", '{"":["/srv/a"]}'],
  ])("rejects %s", (_label, raw) => {
    expect(() => parseCodeRoots(raw)).toThrow(/CONNECTORS_CODE_ROOTS/);
  });

  it("loads from the environment", () => {
    expect(loadCodeRootsConfig({ CONNECTORS_CODE_ROOTS: '{"t1":["/definitely/not/there"]}' }).get("t1")).toEqual(["/definitely/not/there"]);
  });
});
