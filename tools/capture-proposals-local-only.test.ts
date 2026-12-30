// Architectural guard (plan-memory-auto-capture.md; spec-shared-memory.md "Capture proposals"): a capture proposal is a LOCAL
// candidate in `proposals.json` that only `knowhow-axi proposals accept` (a person at a terminal) turns into a note through the
// ordinary remember path. So no server-side read path (search, reflect, fetch, related, beliefs, the notes listener, the wiki)
// may be able to reach the proposals store, and no client read command may either. This fails if a source file gains a
// reference to the store, the queue file or the queue types from anywhere outside the four files that own the capture path.
// Static source scan (the oracle is the spec's "never leaves the machine until accept"; the allow-list below is the spec's, not read off the code).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.name === "dist" || e.name === "test-fixtures") return [];
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
const rel = (f: string): string => path.relative(root, f).split(path.sep).join("/");
const all = [...walk(path.join(root, "packages")), ...walk(path.join(root, "apps"))].map((f) => ({ f: rel(f), text: readFileSync(f, "utf8") }));

const AXI = "packages/knowhow-axi/src/";
const OWNERS = new Set([`${AXI}cli.ts`, `${AXI}cli-wiring.ts`, `${AXI}adapters/proposal-store.ts`, `${AXI}app/proposals-commands.ts`, `${AXI}app/proposals-args.ts`, `${AXI}domain/proposal.ts`, `${AXI}domain/redact-candidate.ts`]);
const STORE_REFS = /proposal-store|proposals-commands|proposals-args|domain\/proposal|redact-candidate|ProposalStorePort|proposals\.json/;

describe("capture proposals stay local (never reachable from a read path)", () => {
  it("scans a real source set", () => {
    expect(all.length).toBeGreaterThan(500);
    expect(all.some(({ f }) => f === `${AXI}adapters/proposal-store.ts`)).toBe(true);
  });

  it("no source outside packages/knowhow-axi mentions the proposals store, the queue file or its types", () => {
    const hits = all.filter(({ f, text }) => !f.startsWith("packages/knowhow-axi/") && STORE_REFS.test(text)).map(({ f }) => f);
    expect(hits).toEqual([]);
  });

  it("no workspace package depends on the knowhow-axi client package", () => {
    const hits = all.filter(({ f, text }) => !f.startsWith("packages/knowhow-axi/") && /from "knowhow-axi|require\("knowhow-axi/.test(text)).map(({ f }) => f);
    expect(hits).toEqual([]);
  });

  it("inside knowhow-axi only the capture path files reference the store (search, fetch, related, query, notes and hook commands never do)", () => {
    const hits = all.filter(({ f, text }) => f.startsWith(AXI) && !OWNERS.has(f) && STORE_REFS.test(text)).map(({ f }) => f);
    // help-text and install/hook wording may MENTION `proposals.json` in prose; they must not import the store.
    const importing = hits.filter((f) => new RegExp(`(import|from)[^\\n]*(proposal-store|proposals-commands|domain/proposal)`).test(all.find((x) => x.f === f)!.text));
    expect(importing).toEqual([]);
  });

  it("the proposals store and rules never open a network connection (no http, net, tls or fetch)", () => {
    for (const f of [`${AXI}adapters/proposal-store.ts`, `${AXI}domain/proposal.ts`, `${AXI}domain/redact-candidate.ts`]) {
      const text = all.find((x) => x.f === f)!.text;
      expect(text, f).not.toMatch(/node:(https?|net|tls|dgram)|\bfetch\(|XMLHttpRequest|WebSocket/);
    }
  });

  it("no server-side state named proposed/proposal can be written by or read for a note (agent-notes owns no proposal store)", () => {
    const hits = all.filter(({ f, text }) => f.startsWith("packages/agent-notes/") && /ProposalStore|proposals\.json|proposal_queue/i.test(text)).map(({ f }) => f);
    expect(hits).toEqual([]);
  });
});
