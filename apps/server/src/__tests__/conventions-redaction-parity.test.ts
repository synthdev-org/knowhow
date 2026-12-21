// Parity between conventions/'s copied secret-shape list and connectors/runtime's `sanitizeLastError`
// (docs/plans/plan-codebase-conventions.md Phase 1, decision 3). conventions/ may not import
// connectors/runtime, so only the composition-root package sees both: this test is the drift alarm.
import { sanitizeLastError } from "@knowhow/connectors-runtime";
import { KNOWN_SECRET_PATTERNS, redact } from "@knowhow/conventions";
import { describe, expect, it } from "vitest";

// One planted secret per kind. Adding a pattern to either module without a sample fails the last test.
const SAMPLES: Record<string, string> = {
  "slack-webhook": "post to https://hooks.slack.com/services/T000/B000/XXXXXXXX failed",
  "url-userinfo": "connect postgres://admin:hunter2@db.internal/app failed",
  "github-pat": "bad credentials ghp_abcdefghijklmnop1234",
  "github-fine-grained-pat": "bad credentials github_pat_11ABCDEFG_abcdefghijklmnopqrst",
  "slack-token": "invalid_auth xoxb-123-456-abcdef",
  "authorization-header": "sent Authorization: Basic dXNlcjpwYXNz",
  bearer: "sent Bearer abc.def.ghi",
  "token-param": "request failed: access_token=s3cr3tvalue",
};

describe("conventions redaction list stays in parity with sanitizeLastError", () => {
  it.each(Object.entries(SAMPLES))("both redact a %s", (kind, planted) => {
    expect(sanitizeLastError(planted)).not.toBe(planted);
    const result = redact(planted, "parity");
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.redactions[kind] ?? 0).toBeGreaterThanOrEqual(1);
      expect(result.text).not.toBe(planted);
    }
  });

  it("has a sample for every pattern kind conventions declares", () => {
    expect(KNOWN_SECRET_PATTERNS.map((p) => p.kind).sort()).toEqual(Object.keys(SAMPLES).sort());
  });
});
