// Capture laws (plan-memory-auto-capture CAP-2.4, R-D): the CLI package never reads the session transcript or
// assistant/tool text from hook stdin, and no agent-facing hint or hook text tells an agent to accept a proposal.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "test-fixtures" ? [] : sources(path.join(dir, e.name))) : e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [path.join(dir, e.name)] : []));
const files = sources(here).map((f) => ({ f: path.relative(here, f), text: readFileSync(f, "utf8") }));

describe("capture laws", () => {
  it("scans a real set of source files", () => expect(files.length).toBeGreaterThan(30));

  it.each(["transcript_path", "last_assistant_message", "tool_response", "tool_output"])("no source reads hook-stdin field %s", (field) => {
    expect(files.filter(({ text }) => text.includes(field)).map(({ f }) => f)).toEqual([]);
  });

  it("the hook stdin parser only exposes cwd, session id, prompt and stop_hook_active", () => {
    const parser = files.find(({ f }) => f === path.join("domain", "hook-context.ts"))!.text;
    const reads = [...parser.matchAll(/\bo\.([a-z_]+)/g)].map((m) => m[1]);
    expect(new Set(reads)).toEqual(new Set(["cwd", "session_id", "prompt", "stop_hook_active", "workspace_roots"]));
  });

  it("no agent-facing suggested_next or hook text names the accept command or a bypass", () => {
    const hits = files.flatMap(({ f, text }) => (f === path.join("domain", "help-text.ts") ? [] : [...text.matchAll(/suggested_next[^\n]*proposals accept|CAPTURE_REASON[^\n]*accept|--yes/g)].map(() => f)));
    expect(hits).toEqual([]);
  });
});
