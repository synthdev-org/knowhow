import { describe, expect, it } from "vitest";
import { KNOWN_SECRET_PATTERNS, SECRET_SHAPES, detectSecretKinds, secretShaped, PROSE_SAFE_KINDS } from "./index.js";

// One planted sample per kind, assembled at runtime so no literal secret sits in the source.
const j = (...p: string[]): string => p.join("");
const SAMPLES: Record<string, string> = {
  "aws-access-key-id": j("AKIA", "ABCDEFGHIJKLMNOP"),
  "github-token": j("gho_", "a".repeat(20)),
  "github-fine-grained-token": j("github_pat_", "a1".repeat(10)),
  "gitlab-pat": j("glpat-", "a".repeat(20)),
  "npm-token": j("npm_", "a".repeat(24)),
  "slack-api-token": j("xoxa-", "1234567890"),
  "google-api-key": j("AIza", "a".repeat(35)),
  "vendor-prefixed-key": j("sk_live_", "abcdefgh1234"),
  "sk-key": j("sk-", "a".repeat(24)),
  "private-key-block": j("-----BEGIN RSA ", "PRIVATE KEY-----"),
  jwt: j("eyJ", "abcdefghij", ".", "abcdefghij", ".sig"),
  "keyword-assignment": "password = hunter22",
  "agent-note-key": j("knk_", "abcdefgh12345678"),
  "keyword-json": `{ secret:"hunter22" }`,
  "keyword-cli-flag": "run --password hunter22",
  "slack-token": j("xox", "b-1234567890"),
  "slack-webhook": "https://hooks.slack.com/services/T000/B000/XXXX",
  "url-userinfo": "postgres://user:pw@host/db",
  "github-fine-grained-pat": j("github_pat_", "b2".repeat(10)),
  "github-pat": j("ghp_", "a".repeat(20)),
  "authorization-header": "Authorization: Basic dXNlcjpwdw",
  bearer: "see Bearer abc.def",
  "token-param": "GET /x?api_token=zzzz1234",
};

describe("secret-shapes", () => {
  it("every shape and known pattern kind has a sample and names it", () => {
    const kinds = [...SECRET_SHAPES, ...KNOWN_SECRET_PATTERNS].map((s) => s.kind);
    for (const kind of new Set(kinds)) expect(detectSecretKinds(SAMPLES[kind] ?? ""), kind).toContain(kind);
  });

  it.each(Object.entries(SAMPLES))("names %s without echoing the secret", (kind, sample) => {
    const out = detectSecretKinds(sample);
    expect(out).toContain(kind);
    expect(JSON.stringify(out)).not.toMatch(/hunter22|dXNlcjpwdw|abcdefghij/);
  });

  it("is repeatable (no stateful /g regex leakage)", () => {
    expect(detectSecretKinds(SAMPLES.bearer!)).toEqual(detectSecretKinds(SAMPLES.bearer!));
    expect(detectSecretKinds(SAMPLES["github-pat"]!)).toContain("github-pat");
  });

  it("returns nothing for clean text and for over-long text", () => {
    expect(detectSecretKinds("just a note about the build")).toEqual([]);
    expect(detectSecretKinds(`${SAMPLES.bearer} ${"x".repeat(20_001)}`)).toEqual([]);
  });

  it("secretShaped keeps the old tripwire semantics: shapes only, not bearer or userinfo", () => {
    expect(secretShaped(SAMPLES["aws-access-key-id"]!)).toBe(true);
    expect(secretShaped("password = hunter22")).toBe(true);
    expect(secretShaped(SAMPLES.bearer!)).toBe(false);
    expect(secretShaped(SAMPLES["url-userinfo"]!)).toBe(false);
    expect(secretShaped(`${SAMPLES["aws-access-key-id"]} ${"x".repeat(20_001)}`)).toBe(false);
  });

  it("parity with the old lists: 15 shapes and the 8 known patterns in original order", () => {
    expect(SECRET_SHAPES).toHaveLength(15);
    expect(KNOWN_SECRET_PATTERNS.map((p) => p.kind)).toEqual([
      "slack-webhook", "url-userinfo", "github-pat", "github-fine-grained-pat",
      "slack-token", "authorization-header", "bearer", "token-param",
    ]);
  });

  it.each([
    [`{"secret":"hunter22"}`],
    [`{'password': 'hunter22'}`],
    [`{"api_key" :"hunter22"}`],
    [`{"auth":\t"hunter22"}`],
  ])("keyword-json catches quoted-key form %s", (text) => {
    expect(detectSecretKinds(text)).toContain("keyword-json");
  });

  it.each([[`{"secretary":"hunter22"}`], [`{"token":""}`], [`{"token":"abc"}`], ["the password: is rotated monthly"]])(
    "keyword-json stays quiet on %s",
    (text) => {
      expect(detectSecretKinds(text)).not.toContain("keyword-json");
    },
  );

  it("agent-note-key needs 8+ key chars and a word boundary", () => {
    expect(detectSecretKinds("knk_short")).not.toContain("agent-note-key");
    expect(detectSecretKinds("xknk_abcdefgh1234")).not.toContain("agent-note-key");
    expect(detectSecretKinds("(knk_abcdefgh1234)")).toContain("agent-note-key");
  });
});

describe("PROSE_SAFE_KINDS", () => {
  it("keeps the broad word-shaped kinds out and the value-shaped kinds in", () => {
    for (const k of ["bearer", "token-param", "authorization-header", "keyword-assignment", "keyword-cli-flag"]) expect(PROSE_SAFE_KINDS.has(k)).toBe(false);
    for (const k of ["agent-note-key", "keyword-json", "github-token", "private-key-block", "url-userinfo"]) expect(PROSE_SAFE_KINDS.has(k)).toBe(true);
  });
});
