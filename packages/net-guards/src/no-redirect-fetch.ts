// Shared redirect-blocking fetch wrapper — extracted (Phase 1 step 5 of
// docs/plans/plan-deliver-axi-cli.md) from the identical check hand-duplicated
// three times in this repo: packages/wiki/src/adapters/export/confluence/
// confluence-write-client.ts, packages/accounts/src/adapters/http/
// oidc-client-http.ts, packages/identity/src/adapters/http/
// jwks-oauth-token-verifier.ts. Migrating those three existing call sites
// onto this shared helper is explicitly out of scope for this change — a
// flagged future refactor, not silently done here.
//
// Calls the underlying fetch with `redirect: "manual"` merged into whatever
// init was passed, then treats any 3xx status OR an `"opaqueredirect"`
// response type as a hard failure: Node's fetch (undici) surfaces a redirect
// as either shape depending on context, so both must be checked (see
// confluence-write-client.ts's header comment for the same reasoning).

export type RedirectKind = "status" | "opaqueredirect";

function formatRedirectKind(status: number, kind: RedirectKind): string {
  return kind === "opaqueredirect" ? "opaqueredirect" : `status ${status}`;
}

export class RedirectBlockedError extends Error {
  readonly status: number;
  readonly kind: RedirectKind;

  constructor(status: number, kind: RedirectKind) {
    super(`fetch blocked a redirect response (${formatRedirectKind(status, kind)})`);
    this.name = "RedirectBlockedError";
    this.status = status;
    this.kind = kind;
  }
}

export const noRedirectFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, { ...init, redirect: "manual" });

  if (response.type === "opaqueredirect") {
    throw new RedirectBlockedError(response.status, "opaqueredirect");
  }

  if (response.status >= 300 && response.status < 400) {
    throw new RedirectBlockedError(response.status, "status");
  }

  return response;
};
