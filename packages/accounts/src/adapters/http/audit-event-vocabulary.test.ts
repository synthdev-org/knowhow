// Keeps `AUDIT_ROUTE_WORDS` (domain/audit-event.ts) in step with the route table: the words the route files name in an `/api/accounts/...` path, plus the
// sub-route words of the project and audit tables, must all be in it, and no word may stay in it once no route file mentions it.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { AUDIT_ROUTE_WORDS } from "../../domain/audit-event.js";

const dir = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(dir)
  .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "http-test-support.ts")
  // Comments out (a `/*` inside a `//` line must not open a block), and regex-literal escapes undone.
  .map((f) => readFileSync(join(dir, f), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).map((l) => l.replace(/\s\/\/.*$/, "")).join("\n").replaceAll("\\/", "/"));
const text = sources.join("\n");

function pathWords(): Set<string> {
  const words = new Set<string>();
  for (const m of text.matchAll(/\/api\/accounts\/[^"'`\s,;]*/g)) {
    for (const raw of m[0].split("/")) {
      const t = raw.replace(/^\(/, "").replace(/[)?$]+$/, "");
      if (/^[a-z][a-z-]{0,31}$/.test(t)) words.add(t);
    }
  }
  return words;
}

describe("AUDIT_ROUTE_WORDS", () => {
  it("holds every word a route file names in an /api/accounts path", () => {
    const missing = [...pathWords()].filter((w) => !AUDIT_ROUTE_WORDS.has(w));
    expect(missing).toEqual([]);
  });

  it("holds no word that no route file mentions any more", () => {
    const found = pathWords();
    const stale = [...AUDIT_ROUTE_WORDS].filter((w) => !found.has(w) && !new RegExp(`["' /]${w}["' /:]`).test(text));
    expect(stale).toEqual([]);
  });
});
