// docs/plans/plan-management-plane.md §2 D4 / WP3: client IP from a TRUSTED
// `X-Forwarded-For`, hop-count-limited — never `req.socket.remoteAddress`
// alone, which (behind the load balancer every deployment sits behind, D1)
// collapses every real client into one bucket, making the whole rate-limit
// scheme pointless.
//
// `X-Forwarded-For` is a comma-separated list a client can prepend arbitrary
// spoofed entries to; only entries appended by OUR OWN trusted proxy chain
// are trustworthy. `trustedProxyHops` is how many proxies stand between this
// process and the internet (config: ACCOUNTS_TRUSTED_PROXY_HOPS) — the
// entry that many hops in FROM THE RIGHT is the one our own infrastructure
// appended, and therefore the only one safe to trust as "the client's IP".
// Example: `XFF: "spoofed, 203.0.113.9"` with 1 trusted hop -> our own edge
// proxy appended `203.0.113.9` (the rightmost entry) after seeing
// `"spoofed"` claimed by the inbound request itself -> `203.0.113.9`.
import type { IncomingMessage } from "node:http";

const XFF_HEADER = "x-forwarded-for";

function firstHeaderValue(raw: string | string[] | undefined): string | undefined {
  return Array.isArray(raw) ? raw[0] : raw;
}

/**
 * Resolves the trustworthy client IP for rate-limit bucketing.
 * - `trustedProxyHops === 0` -> local dev, no proxy in front: the raw socket
 *   address IS the client's, so `X-Forwarded-For` (attacker-suppliable, no
 *   proxy to have appended a trustworthy entry) is never consulted.
 * - Otherwise, parse `X-Forwarded-For`, and take the entry `trustedProxyHops`
 *   deep from the right — everything to the left of that point is
 *   attacker-suppliable and untrusted (see header comment).
 * - An absent header, or one with fewer entries than `trustedProxyHops`
 *   (i.e. genuinely too short to contain a trusted entry — a misconfigured
 *   or bypassed proxy chain), falls back to the socket address rather than
 *   trusting a spoofable position.
 */
export function clientIpFrom(req: IncomingMessage, trustedProxyHops: number): string {
  const socketAddress = req.socket.remoteAddress ?? "unknown";

  if (trustedProxyHops === 0) {
    return socketAddress;
  }

  const rawHeader = firstHeaderValue(req.headers[XFF_HEADER]);
  if (rawHeader === undefined) {
    return socketAddress;
  }

  const hops = rawHeader
    .split(",")
    .map((hop) => hop.trim())
    .filter((hop) => hop.length > 0);

  if (hops.length < trustedProxyHops) {
    return socketAddress;
  }

  const indexFromLeft = hops.length - trustedProxyHops;
  return hops[indexFromLeft] ?? socketAddress;
}
