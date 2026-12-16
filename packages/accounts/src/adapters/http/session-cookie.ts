// Session-cookie parse/serialize (docs/plans/plan-management-plane.md §3.4
// "Session handshake" — D6: "Session = opaque cookie ... raw token NEVER in
// a JSON body"). Genuinely new code (no prior cookie helper exists anywhere
// in this repo to mirror, unlike most of this work package) — kept
// deliberately small: this file only knows the wire format, never anything
// about *when* to set/clear/read the cookie (that's WP3's handler logic).
//
// Attribute string is frozen by §3.4 and MUST match byte-for-byte:
// `HttpOnly; Secure; SameSite=Lax; Path=/api/accounts; Max-Age=<seconds>`.
// Never log the raw token this module serializes/parses (repo-wide rule:
// no session token is ever logged).

/** The one cookie name this module owns (§3.4). */
export const SESSION_COOKIE_NAME = "knowhow_session";

/** Every accounts cookie (session and, per §3.5, CSRF) shares this scope —
 * D1's same-origin reverse-proxy premise maps `/api/accounts` to this one
 * origin's accounts surface only. */
const SESSION_COOKIE_PATH = "/api/accounts";

/**
 * Builds the `Set-Cookie` header value that mints a session (§3.4: set on
 * the responses of `POST /register`, `POST /login`,
 * `POST /invitations/accept` — all three mint sessions). `sessionTtlMs` is
 * converted to whole seconds for `Max-Age` per the HTTP cookie spec (which
 * defines `Max-Age` in seconds, not milliseconds); rounded down so the
 * cookie never outlives the session it names.
 */
export function serializeSessionCookie(token: string, sessionTtlMs: number): string {
  const maxAgeSeconds = Math.floor(sessionTtlMs / 1000);
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Lax; Path=${SESSION_COOKIE_PATH}; Max-Age=${maxAgeSeconds}`;
}

/**
 * Builds the `Set-Cookie` header value that clears the session cookie
 * (§3.4: "Cleared (`Max-Age=0`, same attributes) on `POST /logout`"). The
 * value is the empty string — only `Max-Age=0` is what actually instructs
 * the browser to drop the cookie immediately.
 */
export function serializeClearedSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=${SESSION_COOKIE_PATH}; Max-Age=0`;
}

/** One cookie per SSO attempt (prefix of the state hash), so two tabs do not
 *  overwrite each other's binding secret. */
export function ssoBindingCookieName(stateHashHex: string): string {
  return `knowhow_sso_${stateHashHex.slice(0, 16)}`;
}

/** The secret that ties an SSO callback to the browser that started it. Lax,
 *  not Strict: the callback is a top-level navigation from the IdP. */
export function serializeSsoBindingCookie(stateHashHex: string, secret: string): string {
  return `${ssoBindingCookieName(stateHashHex)}=${secret}; HttpOnly; Secure; SameSite=Lax; Path=${SESSION_COOKIE_PATH}; Max-Age=600`;
}

export function serializeClearedSsoBindingCookie(stateHashHex: string): string {
  return `${ssoBindingCookieName(stateHashHex)}=; HttpOnly; Secure; SameSite=Lax; Path=${SESSION_COOKIE_PATH}; Max-Age=0`;
}

/**
 * Reads one named cookie's value out of an incoming `Cookie` request header
 * (`"a=1; b=2"` — RFC 6265 `cookie-pair` list, no attributes). Returns
 * `undefined` when the header is absent or the named cookie isn't present —
 * callers (the session middleware, WP3) turn that into
 * `AccountsAuthError("missing")`, never a thrown parse error, since an
 * absent cookie is an expected, not exceptional, request shape. Generic
 * over cookie name so the same parser also reads the `knowhow_csrf` cookie
 * (§3.5) — this file just doesn't mint that constant, since ownership of
 * the CSRF cookie's name belongs to WP3's own module.
 */
export function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (cookieHeader === undefined || cookieHeader.trim() === "") {
    return undefined;
  }
  for (const pair of cookieHeader.split(";")) {
    const separatorIndex = pair.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }
    const rawName = pair.slice(0, separatorIndex).trim();
    if (rawName === name) {
      return pair.slice(separatorIndex + 1).trim();
    }
  }
  return undefined;
}
