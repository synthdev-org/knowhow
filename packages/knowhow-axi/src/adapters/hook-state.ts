// Per-session hook state under the OS temp dir, keyed by a hash of session_id. Holds only counters/flags, never
// prompt text, query text or any secret. Files older than MAX_AGE_MS are pruned on each save. Every method is
// best-effort: the hooks are fail-open, so a failing temp dir just means "no state".
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export interface HookState {
  /** UserPromptSubmit hooks seen this session. */
  prompts: number;
  /** The one recall search has been attempted. */
  recalled: boolean;
  /** The one save nudge has been issued. */
  nudged: boolean;
  /** Epoch ms of the last SessionStart recall for a repo key (double-fire guard); unset for session keys. */
  at?: number;
}
export interface HookStatePort {
  load(sessionId: string): HookState;
  /** True only when the state was durably written; callers gating a search on it must skip when false. */
  save(sessionId: string, state: HookState): boolean;
}

export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EMPTY: HookState = { prompts: 0, recalled: false, nudged: false };

// Per-user dir (XDG_RUNTIME_DIR is already 0700 and user-owned; else a uid-suffixed temp dir) so another local user
// cannot pre-create it and force a permanent write failure.
export function defaultStateDir(env: NodeJS.ProcessEnv = process.env, uid: number | undefined = process.getuid?.()): string {
  const xdg = env.XDG_RUNTIME_DIR;
  if (xdg !== undefined && path.isAbsolute(xdg)) return path.join(xdg, "knowhow-axi-hooks");
  return path.join(tmpdir(), `knowhow-axi-hooks-${uid ?? "u"}`);
}

export function createHookState(dir: string = defaultStateDir(), now: () => number = Date.now): HookStatePort {
  const file = (id: string): string => path.join(dir, `${createHash("sha256").update(id).digest("hex").slice(0, 32)}.json`);
  return {
    load(id) {
      try {
        const v = JSON.parse(readFileSync(file(id), "utf8")) as Partial<HookState>;
        return { prompts: Number.isFinite(v.prompts) ? Number(v.prompts) : 0, recalled: v.recalled === true, nudged: v.nudged === true, ...(Number.isFinite(v.at) ? { at: Number(v.at) } : {}) };
      } catch {
        return { ...EMPTY };
      }
    },
    save(id, state) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const target = file(id);
        const tmp = `${target}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
        renameSync(tmp, target);
      } catch {
        return false; // fail-open for the hook, fail-closed for the recall guard
      }
      try {
        for (const f of readdirSync(dir)) {
          const p = path.join(dir, f);
          try {
            if (now() - statSync(p).mtimeMs > MAX_AGE_MS) rmSync(p, { force: true });
          } catch {
            /* one vanished or unreadable file must not abort the sweep */
          }
        }
      } catch {
        /* pruning is best-effort */
      }
      return true;
    },
  };
}
