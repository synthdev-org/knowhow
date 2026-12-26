// `git remote get-url origin` for the SessionStart hook. Undefined when not a checkout, no origin, or git is missing.
import { execFile } from "node:child_process";

export function gitRemote(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("git", ["remote", "get-url", "origin"], { cwd, timeout: 2000, windowsHide: true }, (error, stdout) => {
      const url = error ? "" : stdout.trim();
      resolve(url === "" ? undefined : url);
    });
  });
}
