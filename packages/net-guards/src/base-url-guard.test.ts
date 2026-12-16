// Unit test for isAllowedHostInProduction (docs/plans/plan-complete-wiki.md
// Phase 5 — moved, not duplicated, from `packages/accounts/src/adapters/
// http/issuer-host-guard.test.ts`'s own RFC1918/loopback/DNS-rebinding
// cases now that the check itself lives here; `accounts/`'s own test file
// is unchanged and continues passing against the re-export shim, proving
// the extraction was behavior-preserving).
//
// Every case below uses a LITERAL IP address (or "localhost", resolved
// locally via the OS resolver/hosts file), never a real external hostname
// like "accounts.google.com" the original plan's own prose illustrates:
// Node's dns.lookup() resolves an already-literal IP without any network
// query, so these stay deterministic and network-free (rule-testing rule 5
// — "no flaky tolerance"; a real DNS query in a sandboxed/offline CI runner
// would be exactly the kind of external dependency that rule warns
// against). A well-known public IP (8.8.8.8, Google public DNS) stands in
// for the "allowed" case the plan's own prose uses `https://accounts.
// google.com` for — same "public, non-private address" property, no live
// DNS needed.

import { describe, expect, it, vi } from "vitest";

// The boundary-condition suites below mock node:dns/promises' `lookup` so
// exact private-range edges (e.g. 172.16.0.0 vs 172.15.255.255, or an IPv6
// hextet one past a range boundary) and failure paths (rejection, empty
// resolution) can be pinned deterministically — rule-testing rule 4 ("fakes/
// mocks only at ports"): dns.lookup is Node's own infra API, not a type this
// module owns, and it's the one seam that makes these edges observable
// without a live resolver (rule 5/6 — no flaky, no network-dependent waits).
// `importOriginal` keeps the real implementation as the default so the
// existing literal-IP tests above are unaffected; only tests that opt in via
// `mockResolvedValueOnce`/`mockRejectedValueOnce` override a single call.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: vi.fn(actual.lookup) };
});

import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";

import { isAllowedHostInProduction } from "./base-url-guard.js";

// `lookup` is overloaded (single-address vs. `{ all: true }` array-returning
// forms); the source always calls it with `{ all: true, verbatim: true }`, so
// pin the mock to that one overload rather than letting `vi.mocked()` infer
// whichever overload TypeScript happens to pick for a bare reference.
const mockedLookup = vi.mocked(lookup) as unknown as {
  mockResolvedValueOnce: (value: LookupAddress[]) => void;
  mockRejectedValueOnce: (reason: unknown) => void;
};

describe("isAllowedHostInProduction", () => {
  it("allows a public IPv4 address over https", async () => {
    await expect(isAllowedHostInProduction(new URL("https://8.8.8.8"))).resolves.toBe(true);
  });

  it("allows a public hostname that resolves to a public address (localhost stand-in via /etc/hosts is NOT used here — see header comment)", async () => {
    // A second, different public IP — proves the allow-path isn't special-
    // cased to exactly one address.
    await expect(isAllowedHostInProduction(new URL("https://1.1.1.1"))).resolves.toBe(true);
  });

  it("rejects a non-https scheme, even for an otherwise-public address", async () => {
    await expect(isAllowedHostInProduction(new URL("http://8.8.8.8"))).resolves.toBe(false);
  });

  it("rejects link-local 169.254.169.254 (cloud metadata endpoint)", async () => {
    await expect(isAllowedHostInProduction(new URL("https://169.254.169.254/latest/meta-data"))).resolves.toBe(false);
  });

  it("rejects RFC1918 10.0.0.0/8", async () => {
    await expect(isAllowedHostInProduction(new URL("https://10.0.0.5"))).resolves.toBe(false);
  });

  it("rejects RFC1918 172.16.0.0/12", async () => {
    await expect(isAllowedHostInProduction(new URL("https://172.20.0.5"))).resolves.toBe(false);
  });

  it("rejects RFC1918 192.168.0.0/16", async () => {
    await expect(isAllowedHostInProduction(new URL("https://192.168.1.1"))).resolves.toBe(false);
  });

  it("rejects loopback 127.0.0.0/8", async () => {
    await expect(isAllowedHostInProduction(new URL("https://127.0.0.1"))).resolves.toBe(false);
  });

  it("rejects localhost (resolves to a loopback address)", async () => {
    await expect(isAllowedHostInProduction(new URL("https://localhost"))).resolves.toBe(false);
  });

  it("rejects multicast 224.0.0.0/4", async () => {
    await expect(isAllowedHostInProduction(new URL("https://224.0.0.1"))).resolves.toBe(false);
  });

  it("rejects IPv6 loopback ::1", async () => {
    await expect(isAllowedHostInProduction(new URL("https://[::1]"))).resolves.toBe(false);
  });

  it("rejects IPv6 link-local fe80::/10", async () => {
    await expect(isAllowedHostInProduction(new URL("https://[fe80::1]"))).resolves.toBe(false);
  });

  it("rejects IPv6 unique-local fc00::/7 (the RFC1918 IPv6 analog)", async () => {
    await expect(isAllowedHostInProduction(new URL("https://[fd00::1]"))).resolves.toBe(false);
  });

  it("allows a public IPv6 address over https", async () => {
    // Google public DNS's IPv6 address.
    await expect(isAllowedHostInProduction(new URL("https://[2001:4860:4860::8888]"))).resolves.toBe(true);
  });
});

describe("isAllowedHostInProduction — IPv4-mapped IPv6 addresses", () => {
  const blocked = ["0.1.2.3", "10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.0.1", "224.0.0.1"];

  it.each(blocked)("rejects the literal mapped form of %s", async (v4) => {
    await expect(isAllowedHostInProduction(new URL(`https://[::ffff:${v4}]/`))).resolves.toBe(false);
  });

  it.each(["::ffff:10.0.0.1", "::ffff:a00:1", "0:0:0:0:0:FFFF:7F00:1"])("rejects a hostname resolving to %s", async (address) => {
    mockedLookup.mockResolvedValueOnce([{ address, family: 6 }]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"))).resolves.toBe(false);
  });

  it("allows the mapped form of a public address", async () => {
    await expect(isAllowedHostInProduction(new URL("https://[::ffff:8.8.8.8]/"))).resolves.toBe(true);
  });
});

describe("isAllowedHostInProduction — DNS resolution failure paths (dns.lookup mocked)", () => {
  it("rejects when DNS resolution throws (fails closed)", async () => {
    mockedLookup.mockRejectedValueOnce(new Error("ENOTFOUND"));
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"))).resolves.toBe(false);
  });

  it("rejects when DNS resolution returns no addresses", async () => {
    mockedLookup.mockResolvedValueOnce([]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"))).resolves.toBe(false);
  });

  it("resolves with { all: true, verbatim: true } so every DNS-returned address is checked in resolver order", async () => {
    mockedLookup.mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }]);
    await isAllowedHostInProduction(new URL("https://issuer.example"));
    expect(lookup).toHaveBeenCalledWith("issuer.example", { all: true, verbatim: true });
  });

  it("strips the enclosing brackets from an IPv6 literal host before resolving", async () => {
    mockedLookup.mockResolvedValueOnce([{ address: "::1", family: 6 }]);
    await isAllowedHostInProduction(new URL("https://[::1]"));
    expect(lookup).toHaveBeenCalledWith("::1", { all: true, verbatim: true });
  });

  it("rejects when only one of several resolved addresses is private (checks every address, not just one)", async () => {
    mockedLookup.mockResolvedValueOnce([
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"))).resolves.toBe(false);
  });
});

describe("isPrivateIPv4 boundary ranges (via isAllowedHostInProduction, dns.lookup mocked)", () => {
  const rejectsAddress = async (address: string) => {
    mockedLookup.mockResolvedValueOnce([{ address, family: 4 }]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"))).resolves.toBe(false);
  };
  const allowsAddress = async (address: string) => {
    mockedLookup.mockResolvedValueOnce([{ address, family: 4 }]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"))).resolves.toBe(true);
  };

  it("rejects an unparseable address with the wrong number of octets (fails closed)", () => rejectsAddress("1.2.3"));
  it("rejects an unparseable address with a non-numeric octet (fails closed)", () => rejectsAddress("1.2.3.x"));
  it('rejects 0.0.0.0/8 ("this network")', () => rejectsAddress("0.1.2.3"));
  it("allows 169.x.x.x when the second octet is not 254 (not the cloud-metadata range)", () => allowsAddress("169.1.2.3"));
  it("allows x.254.x.x when the first octet is not 169", () => allowsAddress("1.254.2.3"));
  it("rejects 172.16.0.0/12 at its lower boundary (172.16.x.x)", () => rejectsAddress("172.16.0.1"));
  it("rejects 172.16.0.0/12 at its upper boundary (172.31.x.x)", () => rejectsAddress("172.31.0.1"));
  it("allows 172.15.x.x, just below the RFC1918 172.16.0.0/12 range", () => allowsAddress("172.15.0.1"));
  it("allows 172.32.x.x, just above the RFC1918 172.16.0.0/12 range", () => allowsAddress("172.32.0.1"));
  it("allows 173.20.x.x (first octet not 172, though second octet falls in 16-31)", () => allowsAddress("173.20.0.1"));
  it("allows 192.1.x.x when the second octet is not 168", () => allowsAddress("192.1.0.1"));
  it("allows 1.168.x.x when the first octet is not 192", () => allowsAddress("1.168.0.1"));
  it("rejects 239.x.x.x, the upper boundary of the multicast range", () => rejectsAddress("239.0.0.1"));
  it("allows 240.x.x.x, just above the multicast range", () => allowsAddress("240.0.0.1"));
  it("rejects CGNAT 100.64.0.0/10 at its lower boundary (100.64.x.x)", () => rejectsAddress("100.64.0.1"));
  it("rejects CGNAT 100.64.0.0/10 at its upper boundary (100.127.x.x)", () => rejectsAddress("100.127.0.1"));
  it("allows 100.63.x.x, just below the CGNAT 100.64.0.0/10 range", () => allowsAddress("100.63.0.1"));
  it("allows 100.128.x.x, just above the CGNAT 100.64.0.0/10 range", () => allowsAddress("100.128.0.1"));
});

describe("isPrivateIPv6 boundary ranges (via isAllowedHostInProduction, dns.lookup mocked)", () => {
  const rejectsAddress = async (address: string) => {
    mockedLookup.mockResolvedValueOnce([{ address, family: 6 }]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"))).resolves.toBe(false);
  };
  const allowsAddress = async (address: string) => {
    mockedLookup.mockResolvedValueOnce([{ address, family: 6 }]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"))).resolves.toBe(true);
  };

  it('rejects the unspecified address "::" distinctly from "::1"', () => rejectsAddress("::"));
  it("rejects an address with an unparseable first hextet (fails closed)", () => rejectsAddress("gggg::1"));
  it("allows a compressed address whose leading hextet is zero and not otherwise private (e.g. an IPv4-mapped address)", () =>
    allowsAddress("::ffff:1.2.3.4"));
  it("rejects fe80::/10 at its upper boundary (febf::)", () => rejectsAddress("febf::1"));
  it("allows fe7f::, just below the fe80::/10 link-local range", () => allowsAddress("fe7f::1"));
  it("allows fec0::, just above the fe80::/10 link-local range", () => allowsAddress("fec0::1"));
  it("rejects fc00::/7 at its lower boundary", () => rejectsAddress("fc00::1"));
  it("rejects fc00::/7 at its upper boundary (fdff::)", () => rejectsAddress("fdff::1"));
  it("allows fbff::, just below the fc00::/7 unique-local range", () => allowsAddress("fbff::1"));
  it("allows fe00::, in the gap between the unique-local and link-local ranges", () => allowsAddress("fe00::1"));
  it("rejects ff00::/8 at its lower boundary (the multicast range)", () => rejectsAddress("ff00::1"));
  it("allows feff::, just below the multicast range", () => allowsAddress("feff::1"));
  it("rejects ffff::, the top of the address space (multicast upper boundary)", () => rejectsAddress("ffff::1"));
  it("allows 10000::1, whose leading segment parses above the valid 0xffff hextet ceiling", () => allowsAddress("10000::1"));
});

describe("isAllowedHostInProduction — allowPrivateNetwork escape hatch (docs/plans/plan-complete-wiki.md Phase 5, WIKI_CONFLUENCE_EXPORT_ALLOW_PRIVATE_NETWORK)", () => {
  it("permits a private address when allowPrivateNetwork is true, which the default-false case still rejects", async () => {
    mockedLookup.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"), { allowPrivateNetwork: true })).resolves.toBe(true);

    mockedLookup.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"))).resolves.toBe(false);
  });

  it.each([
    ["169.254.169.254", 4],
    ["::ffff:169.254.169.254", 6],
    ["::ffff:a9fe:a9fe", 6],
    ["fe80::1", 6],
    ["fe80::1%eth0", 6],
    ["fd00:ec2::254", 6],
    ["100.100.100.200", 4],
    ["64:ff9b::6464:64c8", 6],
    ["2002:6464:64c8::1", 6],
  ])("keeps link-local/metadata address %s blocked with allowPrivateNetwork true", async (address, family) => {
    mockedLookup.mockResolvedValueOnce([{ address, family }]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"), { allowPrivateNetwork: true })).resolves.toBe(false);
  });

  it("still requires https even with allowPrivateNetwork true", async () => {
    await expect(isAllowedHostInProduction(new URL("http://10.0.0.5"), { allowPrivateNetwork: true })).resolves.toBe(false);
  });

  it("still fails closed on a DNS resolution error with allowPrivateNetwork true", async () => {
    mockedLookup.mockRejectedValueOnce(new Error("ENOTFOUND"));
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"), { allowPrivateNetwork: true })).resolves.toBe(false);
  });

  it("still fails closed on an empty DNS resolution with allowPrivateNetwork true", async () => {
    mockedLookup.mockResolvedValueOnce([]);
    await expect(isAllowedHostInProduction(new URL("https://issuer.example"), { allowPrivateNetwork: true })).resolves.toBe(false);
  });
});

describe("isAllowedHostInProduction — IPv6 forms that carry an IPv4 address", () => {
  it.each([
    "64:ff9b::10.0.0.1",
    "64:ff9b::169.254.169.254",
    "64:ff9b:1::1",
    "2002:a00:1::1",
    "2002:7f00:1::",
    "::10.0.0.1",
    "::ffff:0:192.168.1.1",
  ])("rejects %s", async (address) => {
    await expect(isAllowedHostInProduction(new URL(`https://[${address}]/`))).resolves.toBe(false);
  });

  it.each(["64:ff9b::8.8.8.8", "2002:808:808::1"])("allows %s, which carries a public address", async (address) => {
    await expect(isAllowedHostInProduction(new URL(`https://[${address}]/`))).resolves.toBe(true);
  });

  it.each(["64:ff9b::169.254.169.254", "2002:a9fe:a9fe::", "::ffff:0:169.254.169.254"])(
    "rejects metadata as %s even with allowPrivateNetwork",
    async (address) => {
      await expect(isAllowedHostInProduction(new URL(`https://[${address}]/`), { allowPrivateNetwork: true })).resolves.toBe(false);
    },
  );
});
