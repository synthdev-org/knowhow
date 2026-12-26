// The opencode (v2) server plugin `install opencode` writes to ~/.config/opencode/plugins/knowhow-axi.js. opencode has
// no shell hooks, so first-prompt recall is a plugin: the `prompt` hook (awaited before the model request) shells out
// to `knowhow-axi hook user-prompt` with the same stdin JSON Claude Code sends, and the `context` hook appends the
// output to the request's system parts (verified on opencode v2.5.1: request-only, never stored in history).
// The CLI already fails open, once-per-session guards, secret-scans the prompt and fences retrieved text. This file
// adds a hard timeout, an output cap, and swallows every error. `server` is a no-op so a v1 loader ignores the file.
export const OPENCODE_PLUGIN_MARKER = "// knowhow-axi managed file";
export const OPENCODE_PLUGIN_FILE = "knowhow-axi.js";

export const OPENCODE_PLUGIN = `${OPENCODE_PLUGIN_MARKER}: edit nothing here; \`knowhow-axi uninstall opencode\` removes it.
import { spawn } from "node:child_process";

const TIMEOUT_MS = 4000;
const MAX_CHARS = 3000;
const MAX_SESSIONS = 200;

// Insertion-ordered maps: drop the oldest entry once past the cap so a long-lived process stays bounded.
function remember(map, key, value) {
  map.set(key, value);
  if (map.size > MAX_SESSIONS) map.delete(map.keys().next().value);
}

function recall(input) {
  return new Promise((resolve) => {
    let out = "";
    let timer;
    const done = (text) => {
      clearTimeout(timer);
      resolve(text);
    };
    try {
      const child = spawn("knowhow-axi", ["hook", "user-prompt"], { stdio: ["pipe", "pipe", "ignore"] });
      timer = setTimeout(() => {
        child.kill();
        done("");
      }, TIMEOUT_MS);
      child.stdout.on("data", (d) => {
        if (out.length < MAX_CHARS) out += d;
      });
      child.on("error", () => done(""));
      child.on("close", () => done(out.length > MAX_CHARS ? "" : out));
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(input));
    } catch {
      done("");
    }
  });
}

export default {
  id: "knowhow-axi",
  server: async () => ({}),
  async setup(ctx) {
    const seen = new Map();
    const found = new Map();
    await ctx.session.hook("prompt", async (event) => {
      try {
        if (seen.has(event.sessionID)) return;
        remember(seen, event.sessionID, true);
        const text = (await recall({ session_id: event.sessionID, cwd: ctx.location.directory, prompt: event.prompt.text })).trim();
        if (text !== "") remember(found, event.sessionID, text);
      } catch {}
    });
    await ctx.session.hook("context", (event) => {
      try {
        const text = found.get(event.sessionID);
        if (text !== undefined) event.system.push({ type: "text", text });
      } catch {}
    });
  },
};
`;
