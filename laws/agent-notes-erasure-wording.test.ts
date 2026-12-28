// lexlegis law (structural) (plan-agent-memory.md Phase 3, HL3-10 erasure claim is logical only): forget and expiry delete a note
// from every read path; they do not promise physical erasure (dead tuples until VACUUM, WAL, replicas and backups keep bytes).
// So no user-facing text about forgetting, expiring or deleting a note may use erasure words ("erased", "permanently", "wiped",
// "irrecoverable", "shredded") in a sentence that does not also deny it ("not", "never", "no"), and the tenant guide and the
// MCP forget description must carry the bounded sentence ("accepted, not yet gone"; the guide also names vacuum and backups).
// Texts scanned: the tenant guide, the agent-notes section of hosting.md, the four memory tool descriptions, the CLI forget/notes
// help, the client READMEs and the metric help strings in agent-notes-metrics.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { helpTextFor } from "../packages/knowhow-axi/src/domain/help-text.ts";
import { FORGET_TOOL_DESCRIPTION, REMEMBER_TOOL_DESCRIPTION, SHARE_TOOL_DESCRIPTION, MY_MEMORIES_TOOL_DESCRIPTION } from "../packages/mcp-server/src/adapters/http/tool-registrations.ts";

const ROOT = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const ERASURE = /\b(erased?|erasure|permanently|wiped?|irrecoverabl[ey]|shredded|unrecoverabl[ey])\b/i;
const DELETION = /\b(forget|forgot|forgotten|expir\w*|delet\w*|ttl)\b/i;
const NOTE = /\b(notes?|memor(y|ies))\b/i;
const DENIAL = /\b(not|never|no|n't|nor|without|cannot)\b|\bdo not\b/i;

const hosting = read("docs/ops/hosting.md");
const texts: Array<{ name: string; text: string }> = [
  { name: "docs/tenant-guides/agent-notes.md", text: read("docs/tenant-guides/agent-notes.md") },
  { name: "docs/ops/hosting.md", text: hosting },
  { name: "REMEMBER_TOOL_DESCRIPTION", text: REMEMBER_TOOL_DESCRIPTION },
  { name: "SHARE_TOOL_DESCRIPTION", text: SHARE_TOOL_DESCRIPTION },
  { name: "FORGET_TOOL_DESCRIPTION", text: FORGET_TOOL_DESCRIPTION },
  { name: "MY_MEMORIES_TOOL_DESCRIPTION", text: MY_MEMORIES_TOOL_DESCRIPTION },
  { name: "cli help: forget", text: helpTextFor("forget") },
  { name: "cli help: notes", text: helpTextFor("notes") },
  { name: "packages/client/README.md", text: read("packages/client/README.md") },
  { name: "packages/client-py/README.md", text: read("packages/client-py/README.md") },
  { name: "agent-notes-metrics.ts help strings", text: read("apps/server/src/agent-notes-runtime/agent-notes-metrics.ts") },
];

/** Sentences: split on sentence punctuation or blank lines, after joining wrapped lines. */
const sentences = (text: string) => text.split(/(?<=[.!?:;])\s+|\n\s*\n|\n(?=\s*[-*|#])/).map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);

// Liveness: the scan must actually see erasure-word sentences (the existing denials), else it has gone blind.
const seen = texts.flatMap((t) => sentences(t.text)).filter((s) => ERASURE.test(s) && DELETION.test(s) && NOTE.test(s)).length;

class ErasureWordingLaw extends Law {
  problems: string[] = [];
  scanned = 0;
  given() {
    this.problems = [];
  }
  actions() {
    return [action("scan", { i: Gen.int(0, texts.length - 1) }, async ({ i }) => {
      const { name, text } = texts[i]!;
      for (const s of sentences(text)) {
        if (!(ERASURE.test(s) && DELETION.test(s) && NOTE.test(s))) continue;
        this.scanned++;
        if (!DENIAL.test(s)) this.problems.push(`${name}: claims erasure of a note: "${s.slice(0, 140)}"`);
      }
    })];
  }
  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
    c.verify(seen > 0, "no sentence with an erasure word was found: the scan is blind");
    const guide = texts[0]!.text;
    c.verify(/accepted/i.test(guide) && /not "gone"|not yet gone|not gone/i.test(guide) && /vacuum/i.test(guide) && /backup/i.test(guide), "tenant guide lost the bounded 'accepted, not gone / vacuum / backup' wording");
    c.verify(/accepted, not yet gone/i.test(FORGET_TOOL_DESCRIPTION), "forget tool description lost 'accepted, not yet gone'");
    c.verify(hosting.includes("permanently erased"), "hosting.md lost its 'do not tell a tenant a note is permanently erased' warning");
  }
}

lawTest(() => new ErasureWordingLaw());
