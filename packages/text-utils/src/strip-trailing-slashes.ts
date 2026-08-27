/** Strips every trailing "/" from `input` via a plain O(n) character scan —
 *  not a regex, so it carries no backtracking risk (typescript:S8786)
 *  regardless of how a caller anchors it. Extracted after
 *  packages/accounts/src/adapters/http/oidc-client-http.ts,
 *  packages/identity/src/adapters/http/jwks-oauth-token-verifier.ts, and
 *  apps/server/src/bootstrap/marketing-server.ts independently reimplemented
 *  the identical fix and drifted (code-review finding). */
export function stripTrailingSlashes(input: string): string {
  let end = input.length;
  while (end > 0 && input.codePointAt(end - 1) === 0x2f /* "/" */) {
    end -= 1;
  }
  return input.slice(0, end);
}
