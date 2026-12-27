import { spawnSync } from "node:child_process";

const spawnInherit = (cmd: string, args: string[]): { status: number | null } => spawnSync(cmd, args, { stdio: "inherit" });
type Run = typeof spawnInherit;

/** Runs `codesign <args>`; throws on a non-zero exit so a half-signed macOS binary is never shipped. */
export function codesign(args: string[], run: Run = spawnInherit): void {
  const result = run("codesign", args);
  if (result.status !== 0) throw new Error(`codesign ${args[0]} failed with status ${result.status}`);
}
