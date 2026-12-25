// Runs the user's `claude` binary (the supported way to edit Claude Code's MCP config). `undefined` means the
// binary is not installed; a result with ok=false means it ran and failed.
import { execFile } from "node:child_process";

export interface ClaudeCliResult {
  ok: boolean;
  stdout: string;
}
export interface ClaudeCli {
  run(args: string[]): Promise<ClaudeCliResult | undefined>;
}

export function createClaudeCli(bin = "claude"): ClaudeCli {
  return {
    run: (args) =>
      new Promise((resolve) => {
        execFile(bin, args, { timeout: 20000, windowsHide: true }, (error, stdout) => {
          if (error && (error as NodeJS.ErrnoException).code === "ENOENT") resolve(undefined);
          else resolve({ ok: !error, stdout: String(stdout) });
        });
      }),
  };
}
