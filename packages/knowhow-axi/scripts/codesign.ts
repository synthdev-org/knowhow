import { spawnSync } from "node:child_process";

type Run = (cmd: string, args: string[]) => { status: number | null };

/** Runs `codesign <args>`; throws on a non-zero exit so a half-signed macOS binary is never shipped. */
export function codesign(args: string[], run: Run = (c, a) => spawnSync(c, a, { stdio: "inherit" })): void {
  const result = run("codesign", args);
  if (result.status !== 0) throw new Error(`codesign ${args[0]} failed with status ${result.status}`);
}
