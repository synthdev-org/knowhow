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
import { BlockList, isIPv4 } from "node:net";

export type IsAllowedHost = (url: URL) => Promise<boolean>;

export interface IsAllowedHostOptions {
  /** Default `false`. See this file's header comment. */
  allowPrivateNetwork?: boolean;
}

/** Adds an IPv4 range and the IPv6 forms that carry it: NAT64 (RFC 6052),
 *  SIIT (RFC 2765), IPv4-compatible and 6to4 (RFC 3056). Checking the embedded
 *  address, not the whole prefix, keeps public hosts reachable over NAT64. */
function addIPv4Subnet(list: BlockList, network: string, prefix: number): void {
  list.addSubnet(network, prefix, "ipv4");
  for (const form of ["64:ff9b::", "::ffff:0:", "::"]) {
    list.addSubnet(`${form}${network}`, 96 + prefix, "ipv6");
  }
  const [a, b, c, d] = network.split(".").map(Number) as [number, number, number, number];
  list.addSubnet(`2002:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}::`, 16 + prefix, "ipv6");
}

/** Blocked even with `allowPrivateNetwork`: link-local and cloud metadata.
 *  `BlockList` also matches the IPv4-mapped IPv6 forms of the IPv4 range. */
// Built on first use, not at import: the admin SPA's bundle reaches this module through
// a barrel, and a module-level `new BlockList()` throws in the browser (node:net is
// stubbed there) even though the guard itself never runs.
let alwaysBlocked: BlockList | undefined;
function alwaysBlockedList(): BlockList {
  if (alwaysBlocked) return alwaysBlocked;
  const list = new BlockList();
  addIPv4Subnet(list, "169.254.0.0", 16);
  list.addSubnet("fe80::", 10, "ipv6");
  list.addAddress("fd00:ec2::254", "ipv6"); // AWS metadata over IPv6
  addIPv4Subnet(list, "100.100.100.200", 32); // Alibaba Cloud metadata, outside link-local
  return (alwaysBlocked = list);
}

/** `BlockList` also matches the IPv4-mapped IPv6 forms (`::ffff:10.0.0.1`,
 *  `::ffff:a00:1`) of every range here, so both families check this one list. */
let privateIPv4: BlockList | undefined;
function privateIPv4List(): BlockList {
  if (privateIPv4) return privateIPv4;
  const list = new BlockList();
  for (const [network, prefix] of [
    ["0.0.0.0", 8], // "this network" (RFC 5735)
    ["10.0.0.0", 8], // RFC1918
    ["127.0.0.0", 8], // loopback
    ["169.254.0.0", 16], // link-local (cloud metadata)
    ["172.16.0.0", 12], // RFC1918
    ["192.168.0.0", 16], // RFC1918
    ["100.64.0.0", 10], // CGNAT (shared address space)
    ["224.0.0.0", 4], // multicast
  ] as const) {
    addIPv4Subnet(list, network, prefix);
  }
  // Local-use NAT64 (RFC 8215): the operator picks the layout, so block it whole.
  list.addSubnet("64:ff9b:1::", 48, "ipv6");
  return (privateIPv4 = list);
}

function isPrivateIPv4(address: string): boolean {
  // Unparseable — fail closed (treat as private/disallowed).
  return !isIPv4(address) || privateIPv4List().check(address, "ipv4");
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

/** First-hextet ranges: link-local fe80::/10, unique local fc00::/7 (RFC1918 IPv6 analog), multicast ff00::/8. */
const PRIVATE_IPV6_HEXTET_RANGES: readonly (readonly [number, number])[] = [
  [0xfe80, 0xfebf],
  [0xfc00, 0xfdff],
  [0xff00, 0xffff],
];

function isPrivateIPv6(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::1" || normalized === "::") return true; // loopback / unspecified
  if (privateIPv4List().check(normalized, "ipv6")) return true; // an IPv6 form of a private IPv4
  const first = firstHextet(normalized);
  if (first === -1) return true; // unparseable — fail closed
  return PRIVATE_IPV6_HEXTET_RANGES.some(([lo, hi]) => first >= lo && first <= hi);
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
    return !addresses.some(({ address, family }) => alwaysBlockedList().check(address, family === 6 ? "ipv6" : "ipv4"));
  }

  return addresses.every(({ address, family }) => !(family === 6 ? isPrivateIPv6(address) : isPrivateIPv4(address)));
}
