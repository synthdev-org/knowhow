// `git rev-parse HEAD` for the `commit` auto-fill (spec-agent-notes.md R25). Undefined when the working
// directory is not a checkout, git is missing, or the answer is not a full SHA-1.
import { execFile } from "node:child_process";

export function gitHead(cwd: string = process.cwd()): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["rev-parse", "HEAD"], { cwd, timeout: 2000, windowsHide: true }, (error, stdout) => {
      const sha = error ? undefined : stdout.trim();
      resolve(sha !== undefined && /^[0-9a-f]{40}$/.test(sha) ? sha : undefined);
    });
  });
}
