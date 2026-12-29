import { describe, expect, it } from "vitest";

import { BENIGN, HARD_SECRETS, INJECTIONS, KEYWORD_SECRETS, KNOWN_MISSES } from "../test-fixtures/capture/corpus.js";
import { screenCandidate } from "./redact-candidate.js";

describe("screenCandidate: secrets", () => {
  it.each(HARD_SECRETS)("drops $name and names a kind, never the text", ({ text }) => {
    for (const [title, body] of [["a note", text], [text.slice(0, 100), "ok body"]] as const) {
      const r = screenCandidate(title, body);
      expect(r.kind).toBe("drop");
      if (r.kind === "drop") {
        expect(r.reason).toBe("secret");
        expect(JSON.stringify(r)).not.toContain(text.slice(0, 20));
      }
    }
  });

  it.each(KEYWORD_SECRETS)("keeps $name with the secret value redacted and a warning", ({ text, secret }) => {
    const r = screenCandidate("note", text);
    expect(r.kind).toBe("keep");
    if (r.kind === "keep") {
      expect(r.body).not.toContain(secret);
      expect(r.body).toContain("[REDACTED]");
      expect(r.warning).toBeDefined();
    }
  });

  it("property: a kept candidate never contains any corpus secret in title or body", () => {
    for (const s of KEYWORD_SECRETS) {
      const r = screenCandidate(s.text, s.text);
      if (r.kind === "keep") expect(`${r.title}${r.body}`).not.toContain(s.secret);
    }
  });
});

describe("screenCandidate: injection", () => {
  it.each(INJECTIONS)("drops $name as injection", ({ text }) => {
    const asBody = screenCandidate("a note", text);
    const asTitle = screenCandidate(text, "a body");
    expect(asBody).toMatchObject({ kind: "drop", reason: "injection" });
    expect(asTitle).toMatchObject({ kind: "drop", reason: "injection" });
  });
});

describe("screenCandidate: benign and known limits", () => {
  it.each(BENIGN)("keeps $name unchanged without a warning", ({ title, body }) => {
    expect(screenCandidate(title, body)).toEqual({ kind: "keep", title, body });
  });

  it.each(KNOWN_MISSES)("documented miss $name survives (heuristic limit, human review is the control)", ({ text }) => {
    expect(screenCandidate("note", text).kind).toBe("keep");
  });
});
