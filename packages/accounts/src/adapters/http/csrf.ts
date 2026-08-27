// docs/plans/plan-management-plane.md §3.5 "CSRF (login only)" — stateless
// double-submit: `GET /api/accounts/csrf` mints a token, sets it as a cookie
// AND returns it in the JSON body; `POST /login` requires a request header
// carrying the SAME value back. A cross-origin attacker can trigger the GET
// (forced navigation/`<img>`), but same-origin policy stops them reading the
// JSON body it returns, so they can never learn the value to put in the
// header — `SameSite=Lax` alone does not defend an unauthenticated,
// session-minting POST like `/login` (§3.5's own reasoning), so this is an
// independent second defense specific to that one route.
//
// This module only knows the wire format (mint/serialize/compare) — WHEN to
// mint/verify is auth-handlers.ts's job, mirroring session-cookie.ts's own
// "this file just doesn't know when to set/clear/read" split.
import { randomBytes } from "node:crypto";

/** The one cookie name this module owns (§3.5). */
export const CSRF_COOKIE_NAME = "knowhow_csrf";

/** The request header `POST /login` must echo the cookie value in (§3.5). */
export const CSRF_HEADER_NAME = "x-csrf-token";

/** Same path scope as the session cookie (session-cookie.ts) — D1's
 * same-origin reverse-proxy premise maps `/api/accounts` to this one
 * origin's accounts surface only. */
const CSRF_COOKIE_PATH = "/api/accounts";

/** A random 32-byte, base64url-encoded token (§3.5: "mints a random 32-byte
 * base64url token") — 256 bits of entropy, unguessable within any rate
 * limit this transport enforces. */
export function mintCsrfToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Builds the `Set-Cookie` header value for the CSRF cookie (§3.5). No
 * `Max-Age` — this is deliberately a session-lifetime cookie, re-minted on
 * every `GET /csrf` the login screen calls on mount (WP8), unlike the
 * session cookie's own fixed TTL. */
export function serializeCsrfCookie(token: string): string {
  return `${CSRF_COOKIE_NAME}=${token}; HttpOnly; Secure; SameSite=Lax; Path=${CSRF_COOKIE_PATH}`;
}

/**
 * The double-submit check itself: the cookie value and the header value must
 * both be present and identical. Absence of either — not just a mismatch —
 * is a failure (§3.5: "mismatch/absence -> 403"), so an attacker who
 * suppresses the cookie entirely (rather than guessing its value) gains
 * nothing.
 */
export function csrfTokenMatches(cookieValue: string | undefined, headerValue: string | undefined): boolean {
  return cookieValue !== undefined && cookieValue.length > 0 && headerValue !== undefined && cookieValue === headerValue;
}
