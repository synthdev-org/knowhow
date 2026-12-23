import { describe, expect, it } from "vitest";

import { hashAgentKey, hashApiKeyToken, hashWebhookToken, hashWikiSharedSecret } from "./hash-token.js";

describe("hashApiKeyToken", () => {
  it("is deterministic for the same token", () => {
    expect(hashApiKeyToken("my-secret-token")).toEqual(hashApiKeyToken("my-secret-token"));
  });

  it("produces different hashes for different tokens", () => {
    expect(hashApiKeyToken("token-a").equals(hashApiKeyToken("token-b"))).toBe(false);
  });

  it("produces a 32-byte (SHA-256) digest", () => {
    expect(hashApiKeyToken("any-token").length).toBe(32);
  });

  it("never returns the plaintext token itself", () => {
    const token = "plaintext-token";
    expect(hashApiKeyToken(token).toString("utf8")).not.toBe(token);
  });
});

describe("hashWikiSharedSecret", () => {
  it("is deterministic for the same secret", () => {
    expect(hashWikiSharedSecret("my-shared-secret")).toEqual(
      hashWikiSharedSecret("my-shared-secret"),
    );
  });

  it("produces different hashes for different secrets", () => {
    expect(hashWikiSharedSecret("secret-a").equals(hashWikiSharedSecret("secret-b"))).toBe(false);
  });

  it("produces a 32-byte (SHA-256) digest", () => {
    expect(hashWikiSharedSecret("any-secret").length).toBe(32);
  });

  it("never returns the plaintext secret itself", () => {
    const secret = "plaintext-secret";
    expect(hashWikiSharedSecret(secret).toString("utf8")).not.toBe(secret);
  });
});

describe("hashWebhookToken", () => {
  it("is deterministic for the same token", () => {
    expect(hashWebhookToken("my-webhook-token")).toEqual(hashWebhookToken("my-webhook-token"));
  });

  it("produces different hashes for different tokens", () => {
    expect(hashWebhookToken("token-a").equals(hashWebhookToken("token-b"))).toBe(false);
  });

  it("produces a 32-byte (SHA-256) digest", () => {
    expect(hashWebhookToken("any-token").length).toBe(32);
  });

  it("never returns the plaintext token itself", () => {
    const token = "plaintext-webhook-token";
    expect(hashWebhookToken(token).toString("utf8")).not.toBe(token);
  });
});

describe("hashAgentKey", () => {
  it("is the same SHA-256 as the other credential hashes and differs per token", () => {
    expect(hashAgentKey("knk_a")).toEqual(hashWebhookToken("knk_a"));
    expect(hashAgentKey("knk_a")).not.toEqual(hashAgentKey("knk_b"));
  });
});
