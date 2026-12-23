import { describe, expect, it } from "vitest";
import { checkNoSecrets, firstSecretPattern } from "./secret-tripwire.js";

const SECRETS: Record<string, string> = {
  "private-key-block": "-----BEGIN RSA PRIVATE KEY-----\nabc",
  "aws-access-key-id": "key AKIAIOSFODNN7EXAMPLE here",
  "github-token": `token ghp_${"a".repeat(36)}`,
  "github-fine-grained-token": `github_pat_${"a".repeat(30)}`,
  "slack-api-token": "xoxb-1234567890-abcdefg",
  "google-api-key": `AIza${"a".repeat(35)}`,
  "agent-note-key": "use knk_abcdefgh12345678 please",
};

describe("secret tripwire", () => {
  for (const [name, text] of Object.entries(SECRETS)) {
    it(`flags ${name} in the body and the title without echoing the text`, () => {
      expect(firstSecretPattern(text)).toBeTruthy();
      const r = checkNoSecrets({ title: "ok", body: text });
      expect(r).toMatchObject({ ok: false, error: { kind: "possible_secret", field: "body" } });
      expect(JSON.stringify(r)).not.toContain(text.slice(5, 25));
      expect(checkNoSecrets({ title: text, body: "ok" })).toMatchObject({ ok: false, error: { field: "title" } });
    });
  }
  it("also catches sk-ant- keys", () => expect(firstSecretPattern(`sk-ant-${"a".repeat(30)}`)).toBeTruthy());
  it("passes clean prose, short ids and mentions of passwords", () => {
    expect(checkNoSecrets({ title: "Retry policy", body: "We use sk8 and the password = rotation docs; AKIA is a prefix." })).toEqual({ ok: true, value: null });
  });
});
