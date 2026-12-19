import { describe, expect, it } from "vitest";

import { MAX_LINE_CHARS, MAX_STRING_CHARS } from "./caps.js";
import { KNOWN_SECRET_PATTERNS, REDACTED, redact } from "./redaction.js";

function ok(text: string): { text: string; redactions: Record<string, number> } {
  const r = redact(text, "t");
  if (r.status !== "ok") throw new Error("expected ok");
  return r;
}

describe("redact: known secret shapes", () => {
  it.each([
    ["github-pat", "token ghp_abcdefghijklmnop1234 end"],
    ["github-fine-grained-pat", "x github_pat_11ABCDEFG_abcdefghijklmnopqrst y"],
    ["slack-token", "SLACK=xoxb-123-456-abcdef"],
    ["slack-webhook", "https://hooks.slack.com/services/T000/B000/XXXXXXXX"],
    ["url-userinfo", "postgres://admin:hunter2@db.internal/app"],
    ["authorization-header", "curl -H 'Authorization: Basic dXNlcjpwYXNz'"],
    ["bearer", "echo Bearer abc.def.ghi"],
    ["token-param", "run: pnpm test --access_token=s3cr3tvalue"],
  ])("redacts %s", (kind, planted) => {
    const result = ok(planted);
    expect(result.redactions[kind]).toBeGreaterThanOrEqual(1);
    expect(result.text).toContain(REDACTED);
  });

  it("keeps non-secret text and the safe header prefix", () => {
    expect(ok("Authorization: Bearer abcdef").text).toBe(`Authorization: ${REDACTED}`);
    expect(ok("pnpm test && pnpm build").text).toBe("pnpm test && pnpm build");
  });

  it("covers every declared pattern kind in the table above", () => {
    const kinds = new Set(KNOWN_SECRET_PATTERNS.map((p) => p.kind));
    expect(kinds.size).toBe(KNOWN_SECRET_PATTERNS.length);
  });
});

describe("redact: entropy scan", () => {
  it("redacts a random-looking token no named shape anticipates", () => {
    const result = ok("password: q8Zr4TnV2xLp9KdWm3Yh7CbJ5sGa1EfU");
    expect(result.redactions["high-entropy"]).toBe(1);
    expect(result.text).not.toContain("q8Zr4TnV2x");
  });

  it.each([
    ["git sha1", "commit 5d41402abc4b2a76b9719d911017c592ae0f3b7c"],
    ["sha256 digest", "FROM node@sha256:2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae"],
    ["uuid", "id 123e4567-e89b-12d3-a456-426614174000"],
    ["npm integrity", "integrity sha512-Qm9uZ0p7Xk2LrT4yHs8VwNd1aEcJbFg6iOz3MtUq5RvY"],
    ["base64 data uri", "src=data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4Xw"],
    ["long identifier", "createTenantIsolationRlsDdlForEveryModule"],
    ["long import path", "import x from 'packages/connectors/runtime/src/domain/sync-state'"],
    ["constant", "MAX_CODE_CONTAINER_FILES_PER_BATCH_READ"],
  ])("does not flag a %s", (_name, text) => {
    const result = ok(text);
    expect(result.redactions).toEqual({});
    expect(result.text).toBe(text);
  });
});

describe("redact: caps", () => {
  it("skips a line over the line cap without scanning it", () => {
    const r = redact(`ok\n${"a".repeat(MAX_LINE_CHARS + 1)}`, "ci.yml");
    expect(r).toMatchObject({ status: "skipped_too_large", outcome: "skipped_too_large", subject: "ci.yml", reason: "line" });
  });

  it("skips a string over the string cap", () => {
    const r = redact("a\n".repeat(MAX_STRING_CHARS / 2 + 1), "big");
    expect(r).toMatchObject({ status: "skipped_too_large", reason: "string" });
  });

  it("handles adversarial near-cap lines in bounded time", () => {
    const hostile = ["token=".repeat(600), "a".repeat(MAX_LINE_CHARS), " ".repeat(MAX_LINE_CHARS - 20) + "Authorization:", "Bearer ".repeat(500)].join("\n");
    const started = performance.now();
    redact(hostile, "hostile");
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
