// Unit test for sanitizeLastError (rule-testing rule 1 — new logic requires
// a unit test in the same change). Fixture list covers every pattern named
// in this file's own header comment (docs/specs/spec-connector-health.md
// Decision 3's four literal examples, plus plan-deliver-connector-health.md
// Assumption A6's expanded set). connectors/webhook re-exports this same
// function rather than keeping its own copy, so this is the only suite that
// needs to cover it.

import { describe, expect, it } from "vitest";

import { sanitizeLastError } from "./sanitize-last-error.js";

describe("sanitizeLastError", () => {
  it("returns null verbatim for a null input", () => {
    expect(sanitizeLastError(null)).toBeNull();
  });

  it("returns a plain error message with no secrets unchanged", () => {
    const raw = "connection timed out after 30000ms";
    expect(sanitizeLastError(raw)).toBe(raw);
  });

  it("redacts an Authorization: Bearer <token> header as one unit", () => {
    const raw = "GET https://api.confluence.example.com/rest failed: Authorization: Bearer abc123.def456-ghi789";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("abc123.def456-ghi789");
    expect(sanitized).toContain("Authorization: [REDACTED]");
  });

  it("redacts a standalone Bearer <token> not prefixed by Authorization:", () => {
    const raw = "sent credential Bearer abc123.def456-ghi789 to endpoint";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("abc123.def456-ghi789");
    expect(sanitized).toContain("Bearer [REDACTED]");
  });

  it("redacts a token= query parameter", () => {
    const raw = "request to https://slack.example.com/api?token=xoxb-fake-not-a-real-token-shape failed";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("xoxb-fake-not-a-real-token-shape");
  });

  it("redacts an apikey= query parameter", () => {
    const raw = "GET https://api.github.example.com/repos?apikey=super-secret-value returned 401";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("super-secret-value");
  });

  it("redacts a standalone Authorization: header not shaped like Bearer", () => {
    const raw = "request failed — Authorization: raw-opaque-credential-xyz";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("raw-opaque-credential-xyz");
    expect(sanitized).toContain("Authorization: [REDACTED]");
  });

  it("redacts userinfo embedded in a URL", () => {
    const raw = "failed to connect to https://svc-account:hunter2@internal.example.com/webhook";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("svc-account:hunter2");
  });

  it("redacts a GitHub PAT (ghp_ prefix)", () => {
    const raw = "GitHub API rejected credential ghp_1234567890abcdefghijklmnopqrstuvwx";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwx");
  });

  it("redacts a GitHub PAT (github_pat_ prefix)", () => {
    const raw = "GitHub API rejected credential github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz");
  });

  it("redacts a Slack bot token (xoxb-)", () => {
    const raw = "Slack API rejected token xoxb-1234567890-abcdefghijklmnop";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("xoxb-1234567890-abcdefghijklmnop");
  });

  it("redacts a Slack user token (xoxp-)", () => {
    const raw = "Slack API rejected token xoxp-1234567890-abcdefghijklmnop";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("xoxp-1234567890-abcdefghijklmnop");
  });

  it("redacts the secret embedded in a Slack incoming-webhook URL's PATH, not just its query/userinfo", () => {
    const raw =
      "POST https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX returned 404";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX");
    expect(sanitized).toContain("hooks.slack.com/services/[REDACTED]");
  });

  it("strips query string and userinfo from an unmatched-but-URL-shaped last_error via the native URL fallback", () => {
    // `signature=` is not one of the named patterns (token=/apikey=) — this
    // proves the URL-based fallback branch itself, not any named pattern.
    const raw = "webhook delivery failed: https://tenant.example.com/callback?signature=abcdef0123456789&id=42";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("signature=abcdef0123456789");
    expect(sanitized).not.toContain("id=42");
    expect(sanitized).toContain("https://tenant.example.com/callback");
  });

  it("leaves a URL with no query string or userinfo untouched by the fallback", () => {
    const raw = "GET https://api.confluence.example.com/rest/api/space/ARCH returned 500";
    expect(sanitizeLastError(raw)).toBe(raw);
  });

  it("redacts a secret embedded in a URL fragment (OAuth implicit-flow callback)", () => {
    const raw =
      "OAuth callback failed: https://idp.example.com/callback#access_token=SECRETVALUE&token_type=Bearer";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("SECRETVALUE");
    expect(sanitized).toContain("https://idp.example.com/callback");
  });

  it("redacts an access_token= parameter appearing outside a parseable URL", () => {
    const raw = "token refresh failed: access_token=SECRETVALUE&token_type=Bearer";
    const sanitized = sanitizeLastError(raw);
    expect(sanitized).not.toContain("SECRETVALUE");
    expect(sanitized).toContain("access_token=[REDACTED]");
  });
});
