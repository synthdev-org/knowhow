import { describe, expect, it } from "vitest";
import { isDisputeRef, parseNoteFields, validateKey, validateTitle } from "./grammar.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const base = { title: "Retry policy", body: "Use exponential backoff." };
const parse = (extra: Record<string, unknown> = {}, base2: Record<string, unknown> = base) => parseNoteFields({ ...base2, ...extra }, A);
const errField = (r: ReturnType<typeof parse>) => (!r.ok && "field" in r.error ? r.error.field : undefined);

describe("validateKey", () => {
  it.each(["a", "payments/retry-policy", "a.b_c-d/e", "a".repeat(200)])("accepts %s", (k) => expect(validateKey(k).ok).toBe(true));
  it.each(["", "A", "-a", "a:b", "a..b", "a//b", "a/", "/a", "a b", "a\nb", "a".repeat(201), "a/b\n", 5 as unknown as string])("rejects %j", (k) => expect(validateKey(k).ok).toBe(false));
});

describe("parseNoteFields", () => {
  it("accepts a minimal note with defaults", () => {
    expect(parse()).toEqual({ ok: true, value: { title: "Retry policy", body: "Use exponential backoff.", tags: [], paths: [], disputes: [] } });
  });
  it("rejects unknown fields, including a body key and supersedes, instead of dropping them", () => {
    for (const f of ["key", "supersedes", "asserted_at", "scopes"]) expect(parse({ [f]: "x" })).toEqual({ ok: false, error: { kind: "unknown_field", field: f } });
  });
  it.each([null, [], "x", 3])("rejects a non-object body %j", (raw) => expect(parseNoteFields(raw, A).ok).toBe(false));

  describe("title", () => {
    it.each(["a\nb", "a\rb", "a\tb", "a\u0000b", "a\u200Bb", "a\u2028b", "a\u2029b", "   ", "", "a".repeat(201)])("rejects %j", (t) => expect(errField(parse({ title: t }))).toBe("title"));
    it("accepts 200 chars and NFC-normalises", () => {
      expect(parse({ title: "a".repeat(200) }).ok).toBe(true);
      const r = validateTitle("e\u0301");
      expect(r).toEqual({ ok: true, value: "\u00e9" });
    });
    it("counts code points, not UTF-16 units", () => expect(parse({ title: "😀".repeat(200) }).ok).toBe(true));
    it("rejects a missing or non-string title", () => {
      expect(errField(parse({}, { body: "x" }))).toBe("title");
      expect(errField(parse({ title: 4 }))).toBe("title");
    });
  });

  describe("body", () => {
    it("rejects empty and whitespace-only", () => {
      expect(errField(parse({ body: "" }))).toBe("body");
      expect(errField(parse({ body: " \n\t " }))).toBe("body");
    });
    it("rejects NUL, other controls and lone surrogates; allows \\n \\r \\t", () => {
      for (const b of ["a\u0000b", "a\u001bb", "a\u007fb", "a\uD800b"]) expect(errField(parse({ body: b }))).toBe("body");
      expect(parse({ body: "a\n\r\tb" }).ok).toBe(true);
    });
    it("is too_large over the char cap and exactly ok at it", () => {
      expect(parse({ body: "x".repeat(900) }).ok).toBe(true);
      expect(parse({ body: "x".repeat(901) })).toMatchObject({ ok: false, error: { kind: "too_large", field: "body" } });
    });
    it("applies the byte cap with multi-byte text", () => {
      const caps = { bodyMaxChars: 20_000, bodyMaxBytes: 32 * 1024 };
      const r = parseNoteFields({ ...base, body: "€".repeat(10_923) }, A, caps); // 3 bytes each = 32,769
      expect(r).toMatchObject({ ok: false, error: { kind: "too_large" } });
      expect(parseNoteFields({ ...base, body: "€".repeat(10_922) }, A, caps).ok).toBe(true);
    });
  });

  describe("repo", () => {
    it.each(["a", "org/repo", "a.b_c-d", "a".repeat(100)])("accepts %s", (repo) => expect(parse({ repo }).ok).toBe(true));
    it.each(["A", "a/b/c", "a:b", "note:x", "group:x", "project:x", "a\nb", "a b", "/a", "a/", "", "a".repeat(101), "_"])("rejects %j", (repo) => expect(errField(parse({ repo }))).toBe("repo"));
  });

  describe("tags", () => {
    it("de-duplicates and accepts 10", () => {
      const r = parse({ tags: ["a", "a", "b"] });
      expect(r.ok && r.value.tags).toEqual(["a", "b"]);
      expect(parse({ tags: Array.from({ length: 10 }, (_, i) => `t${i}`) }).ok).toBe(true);
    });
    it("rejects 11, bad shapes and smuggling", () => {
      expect(errField(parse({ tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }))).toBe("tags");
      for (const t of ["A", "a\nAuthor: x", "a,b", "a:b", "", "a".repeat(41), 5]) expect(errField(parse({ tags: [t] }))).toBe("tags");
      expect(errField(parse({ tags: "a" }))).toBe("tags");
    });
  });

  describe("paths", () => {
    const withRepo = (paths: unknown) => parse({ repo: "r", paths });
    it("accepts files and #symbols", () => expect(withRepo(["src/a.ts", "src/a.ts#Foo.bar", "@scope/pkg/x+y.js"]).ok).toBe(true));
    it.each(["/etc/passwd", "../x", "a/../b", "a/./b", "a//b", "a/", "a/b#1x", "a/b#", "a b", "a\nb", "a,b", "", "#x", "./a", "a/b#" + "x".repeat(101), "a".repeat(301)])("rejects %j", (p) => expect(errField(withRepo([p]))).toBe("paths"));
    it("rejects more than 20 and de-duplicates", () => {
      expect(errField(withRepo(Array.from({ length: 21 }, (_, i) => `f${i}`)))).toBe("paths");
      const r = withRepo(["a", "a"]);
      expect(r.ok && r.value.paths).toEqual(["a"]);
    });
    it("requires repo", () => expect(parse({ paths: ["a"] })).toMatchObject({ ok: false, error: { field: "paths" } }));
  });

  describe("commit", () => {
    it("accepts 7-40 lowercase hex with repo", () => {
      expect(parse({ repo: "r", commit: "abcdef0" }).ok).toBe(true);
      expect(parse({ repo: "r", commit: "a".repeat(40) }).ok).toBe(true);
    });
    it.each(["abcdef", "a".repeat(41), "ABCDEF0", "xyzxyzx", "abcdef0\n"])("rejects %j", (c) => expect(errField(parse({ repo: "r", commit: c }))).toBe("commit"));
    it("requires repo", () => expect(errField(parse({ commit: "abcdef0" }))).toBe("commit"));
  });

  describe("disputes", () => {
    it("accepts another author's ref", () => expect(parse({ disputes: [`${B}/payments/retry`] }).ok).toBe(true));
    it("rejects own namespace, bad uuid, bad key, over 5, non-array", () => {
      expect(errField(parse({ disputes: [`${A}/k`] }))).toBe("disputes");
      for (const d of ["k", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA/k", `${B}/`, `${B}/A`, `${B}/a..b`, "x/k", `${B}k`]) expect(errField(parse({ disputes: [d] }))).toBe("disputes");
      const six = Array.from({ length: 6 }, (_, i) => `${B}/k${i}`);
      expect(errField(parse({ disputes: six }))).toBe("disputes");
      expect(errField(parse({ disputes: `${B}/k` }))).toBe("disputes");
    });
    it("isDisputeRef splits at the uuid", () => {
      expect(isDisputeRef(`${B}/a/b`)).toBe(true);
      expect(isDisputeRef(`${B}`)).toBe(false);
    });
  });
});
