import { describe, expect, it } from "vitest";

import { InsecureTransportError } from "./config.js";
import { InvalidNotesUrlError, MissingNotesKeyError, MissingNotesUrlError, resolveNotesConfig } from "./notes-config.js";

const KEY = "knk_secret";

describe("resolveNotesConfig", () => {
  it("flag wins over env; timeout defaults to 15000", () => {
    const c = resolveNotesConfig({ notesUrl: "https://flag.example" }, { KNOWHOW_NOTES_URL: "https://env.example", KNOWHOW_NOTES_KEY: KEY });
    expect(c.baseUrl.hostname).toBe("flag.example");
    expect(c.key).toBe(KEY);
    expect(c.timeoutMs).toBe(15000);
  });

  it("reads URL and timeout from env", () => {
    const c = resolveNotesConfig({}, { KNOWHOW_NOTES_URL: "https://n.example/notes", KNOWHOW_NOTES_KEY: KEY, KNOWHOW_AXI_TIMEOUT_MS: "900" });
    expect(c.baseUrl.pathname).toBe("/notes");
    expect(c.timeoutMs).toBe(900);
    expect(resolveNotesConfig({ timeoutMs: "oops" }, { KNOWHOW_NOTES_URL: "https://n.example", KNOWHOW_NOTES_KEY: KEY }).timeoutMs).toBe(15000);
  });

  it("requires the URL and the notes key; the search key is not a substitute", () => {
    expect(() => resolveNotesConfig({}, { KNOWHOW_NOTES_KEY: KEY })).toThrow(MissingNotesUrlError);
    expect(() => resolveNotesConfig({}, { KNOWHOW_NOTES_URL: "https://n.example" })).toThrow(MissingNotesKeyError);
    expect(() => resolveNotesConfig({}, { KNOWHOW_NOTES_URL: "https://n.example", KNOWHOW_API_KEY: "x" } as never)).toThrow(MissingNotesKeyError);
  });

  it("refuses plaintext http:// to a non-loopback host, allows loopback", () => {
    const env = { KNOWHOW_NOTES_KEY: KEY };
    expect(() => resolveNotesConfig({ notesUrl: "http://notes.example.com" }, env)).toThrow(InsecureTransportError);
    expect(() => resolveNotesConfig({ notesUrl: "http://10.0.0.5:3680" }, env)).toThrow(InsecureTransportError);
    for (const ok of ["http://localhost:3680", "http://127.0.0.1:3680", "http://[::1]:3680", "http://LOCALHOST.:3680"]) {
      expect(resolveNotesConfig({ notesUrl: ok }, env).baseUrl.protocol).toBe("http:");
    }
  });

  it("refuses a malformed URL and non-http(s) schemes", () => {
    const env = { KNOWHOW_NOTES_KEY: KEY };
    expect(() => resolveNotesConfig({ notesUrl: "not a url" }, env)).toThrow(InvalidNotesUrlError);
    expect(() => resolveNotesConfig({ notesUrl: "ftp://x.example" }, env)).toThrow(InvalidNotesUrlError);
  });
});
