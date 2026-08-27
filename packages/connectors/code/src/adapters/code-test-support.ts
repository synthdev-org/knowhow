// Shared scripted-`GitExec` test helpers for this module's own test files
// (mirrors confluence/'s `confluence-test-support.ts` naming/pattern). NOT
// exported from the barrel (`index.ts`) — this is a cross-test-file helper
// internal to the code module, not part of its public surface.
import type { GitExec } from "./git-cli.js";

export interface ScriptedGitError {
  code?: string;
  stderr?: string;
}

export type ScriptedGitResponse = string | { readonly throws: ScriptedGitError };

/** Keys a scripted `git` exec stub by the joined argv (`args.join(" ")`) —
 *  the same "key by the thing that actually varies between calls" design
 *  `confluence-test-support.ts` and `FakeConnector` both use. `cwd` is
 *  deliberately ignored by the key (this module's tests never need to
 *  distinguish two calls that differ only by repository path). */
export function scriptedGitExec(responses: Record<string, ScriptedGitResponse>): GitExec {
  return async (args) => {
    const key = args.join(" ");
    const response = responses[key];
    if (response === undefined) {
      throw new Error(`scriptedGitExec: no scripted response for "git ${key}"`);
    }
    if (typeof response === "string") return response;

    const error = new Error("scripted git error") as Error & ScriptedGitError;
    if (response.throws.code !== undefined) error.code = response.throws.code;
    if (response.throws.stderr !== undefined) error.stderr = response.throws.stderr;
    throw error;
  };
}
