import { describe, expect, it } from "vitest";

import { hashForLog, logSafeKey } from "./rate-limit-log.js";

describe("logSafeKey", () => {
  it("replaces an email-bearing key with a 12-char hex hash containing no email", () => {
    const out = logSafeKey("email:203.0.113.1:victim@example.com");
    expect(out).toMatch(/^[0-9a-f]{12}$/);
    expect(out).not.toContain("victim");
  });

  it("is stable per key and distinct across keys", () => {
    expect(logSafeKey("email:a@x.io")).toBe(logSafeKey("email:a@x.io"));
    expect(logSafeKey("email:a@x.io")).not.toBe(logSafeKey("email:b@x.io"));
  });

  it("leaves IP and tenant keys readable", () => {
    expect(logSafeKey("203.0.113.1")).toBe("203.0.113.1");
  });
});

describe("hashForLog", () => {
  it("returns a stable 12-char hex hash without the value", () => {
    const out = hashForLog("victim@example.com");
    expect(out).toMatch(/^[0-9a-f]{12}$/);
    expect(out).toBe(hashForLog("victim@example.com"));
  });
});
