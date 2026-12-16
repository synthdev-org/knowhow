// Shared SSRF mitigation for an admin-supplied base URL — extracted from
// `packages/accounts/src/adapters/http/issuer-host-guard.ts` (docs/plans/
// plan-complete-wiki.md Phase 5, "packages/net-guards/ ... fixes a
// plan-review code-reuse finding") once a second real consumer
// (`packages/wiki/src/adapters/export/confluence/confluence-base-url-guard.ts`,
// guarding the admin-configured Confluence `baseUrl`) needed the exact same
// check `accounts/`'s OIDC `issuer` guard already implemented — the same
// "a plain function with no domain/app/adapters split" ceremony-skipping
// rule `packages/crypto/` already set (architecture.md), applied in the
// direction that now warrants extraction rather than a third copy.
//
// `accounts/adapters/http/issuer-host-guard.ts` is now a thin re-export
// shim over this file — behavior-preserving, no logic change; its own
// tests (`issuer-host-guard.test.ts`) continue to pass unmodified, proving
// the extraction didn't change anything observable for that caller.
//
// Rule: https-only, and every DNS-resolved address for the hostname must be
// public (never RFC1918/CGNAT/loopback/link-local/multicast) — fails CLOSED
// (disallowed) on a DNS resolution error, an empty resolution, or any
// resolved address falling in a private range. Deliberately checks ALL
// resolved addresses (`{ all: true }`), not just the first: rejecting if ANY
// is private, since which address is actually used for the outbound
// connection isn't otherwise controlled by this check alone.
//
// `allowPrivateNetwork` (default `false`, matching `accounts/`'s original,
// unconditional strict behavior exactly) is a NEW option this extraction
// adds — accounts/'s own callers never pass it, so their behavior is
// unchanged. It exists because a second consumer, wiki/'s Confluence export
// (docs/plans/plan-complete-wiki.md Phase 5), has a genuinely different
// trust boundary: self-hosted enterprise Confluence instances commonly live
// on private network addresses by design, so the same policy that correctly
// protects an admin-supplied OIDC issuer could make that feature
// non-functional for a realistic self-hosted deployment. Callers that need
// the escape hatch pass `{ allowPrivateNetwork: true }` explicitly
// (wiki/'s own `WIKI_CONFLUENCE_EXPORT_ALLOW_PRIVATE_NETWORK` env var,
// default `false`, resolved by that module's own composition-root config —
// never read from `process.env` in here, architecture rule 13). When
// `allowPrivateNetwork` is `true`, the https-only requirement and the
// fail-closed-on-resolution-failure behavior both still apply, and link-local
// (cloud metadata) stays blocked — only the private/loopback/multicast range
// check is skipped.
//
// Residual, accepted gap (same one `issuer-host-guard.ts` originally
// documented): an attacker who controls the target's own DNS could still
// serve a public IP to THIS pre-connect check and a private IP to the
// actual connection via a near-zero-TTL DNS-rebinding attack. Closing that
// fully needs IP-pinning the resolved address to the actual socket (a
// custom `dns.lookup`/agent) — not built in v1.

import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";

export type IsAllowedHost = (url: URL) => Promise<boolean>;

export interface IsAllowedHostOptions {
  /** Default `false`. See this file's header comment. */
  allowPrivateNetwork?: boolean;
}

/** Blocked even with `allowPrivateNetwork`: link-local and cloud metadata.
 *  `BlockList` also matches the IPv4-mapped IPv6 forms of the IPv4 range. */
const ALWAYS_BLOCKED = new BlockList();
ALWAYS_BLOCKED.addSubnet("169.254.0.0", 16, "ipv4");
ALWAYS_BLOCKED.addSubnet("fe80::", 10, "ipv6");
ALWAYS_BLOCKED.addAddress("fd00:ec2::254", "ipv6"); // AWS metadata over IPv6

function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => Number.isNaN(part))) {
    // Unparseable — fail closed (treat as private/disallowed).
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // "this network" (RFC 5735)
  if (a === 10) return true; // RFC1918 10.0.0.0/8
  if (a === 127) return true; // loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local 169.254.0.0/16 (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (shared address space) 100.64.0.0/10
  if (a >= 224 && a <= 239) return true; // multicast 224.0.0.0/4
  return false;
}

/** First 16-bit group of an IPv6 address, as an integer — good enough for
 *  the coarse prefix checks below without a full canonicalization pass (this
 *  file's header comment already accepts the DNS-rebinding residual gap;
 *  exhaustive IPv6 canonicalization isn't the marginal risk worth closing
 *  here). Compressed leading "::" (unspecified/loopback-adjacent) yields 0,
 *  which the loopback/`"::"` check above already special-cases. */
function firstHextet(address: string): number {
  const first = address.split(":")[0] ?? "";
  if (first === "") return 0;
  const parsed = Number.parseInt(first, 16);
  return Number.isNaN(parsed) ? -1 : parsed;
}

function isPrivateIPv6(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::1" || normalized === "::") return true; // loopback / unspecified
  const first = firstHextet(normalized);
  if (first === -1) return true; // unparseable — fail closed
  if (first >= 0xfe80 && first <= 0xfebf) return true; // link-local fe80::/10
  if (first >= 0xfc00 && first <= 0xfdff) return true; // unique local fc00::/7 (RFC1918 IPv6 analog)
  if (first >= 0xff00 && first <= 0xffff) return true; // multicast ff00::/8
  return false;
}

/** Production predicate — https-only, DNS-resolved RFC1918/loopback/
 *  link-local/multicast ranges rejected unless `options.allowPrivateNetwork`
 *  is `true` (see this file's header comment). */
export async function isAllowedHostInProduction(url: URL, options?: IsAllowedHostOptions): Promise<boolean> {
  if (url.protocol !== "https:") {
    return false;
  }

  // `URL.hostname` keeps the enclosing `[...]` for an IPv6 literal host
  // (unlike `URL.host`'s own documented bracket-stripping behavior for some
  // other consumers) — `dns.lookup` rejects the bracketed form outright, so
  // strip it before resolving. A bare hostname/IPv4 literal has no brackets
  // to strip, so this is a no-op for those.
  const hostname = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;

  let addresses: { address: string; family: number }[];
  try {
    // Node's dns.lookup resolves an already-literal IP address immediately
    // without a real query — this covers both a hostname AND a literal IP
    // target (e.g. "https://169.254.169.254/") via the same code path.
    addresses = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    return false; // resolution failure — fail closed
  }

  if (addresses.length === 0) {
    return false;
  }

  if (options?.allowPrivateNetwork) {
    return !addresses.some(({ address, family }) => ALWAYS_BLOCKED.check(address, family === 6 ? "ipv6" : "ipv4"));
  }

  return addresses.every(({ address, family }) => !(family === 6 ? isPrivateIPv6(address) : isPrivateIPv4(address)));
}
