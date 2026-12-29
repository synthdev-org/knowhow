// Where `install` gets SKILL.md: a local file (`--skill-file`) or the server's /skills/knowhow/SKILL.md (the
// skills listener runs on its own port, so its base URL is given explicitly via `--skills-url`/KNOWHOW_SKILLS_URL).
// Undefined when no source is configured or it fails; the caller reports that and carries on.
import { readFileSync } from "node:fs";

import { isLoopbackHostname } from "../domain/config.js";

/** Largest SKILL.md body `install` will accept; anything bigger is treated as a failed fetch, never truncated. */
export const MAX_SKILL_BYTES = 1024 * 1024;
export const SKILL_PATH = "skills/knowhow/SKILL.md"; // relative: keeps a path prefix on the base URL

// The text becomes agent instructions: plaintext only to loopback, like the credentialed transport.
function isAllowedSkillUrl(target: URL): boolean {
  return target.protocol === "https:" || (target.protocol === "http:" && isLoopbackHostname(target.hostname));
}

export function createSkillSource(opts: { file?: string; url?: string; timeoutMs?: number }): () => Promise<string | undefined> {
  return async () => {
    try {
      if (opts.file !== undefined) return readFileSync(opts.file, "utf8");
      if (opts.url === undefined) return undefined;
      const target = new URL(SKILL_PATH, opts.url.endsWith("/") ? opts.url : `${opts.url}/`);
      if (!isAllowedSkillUrl(target)) return undefined;
      const res = await fetch(target, { redirect: "error", signal: AbortSignal.timeout(opts.timeoutMs ?? 5000) });
      return res.ok ? await readCapped(res) : undefined;
    } catch {
      return undefined;
    }
  };
}

async function readCapped(res: Response): Promise<string | undefined> {
  const declared = Number(res.headers.get("content-length"));
  if (declared > MAX_SKILL_BYTES || !res.body) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.byteLength;
    if (total > MAX_SKILL_BYTES) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
