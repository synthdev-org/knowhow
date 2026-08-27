import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";

import { clientIpFrom } from "./client-ip.js";

function fakeReq(opts: { remoteAddress?: string; xff?: string | string[] }): IncomingMessage {
  return {
    socket: { remoteAddress: opts.remoteAddress },
    headers: opts.xff === undefined ? {} : { "x-forwarded-for": opts.xff },
  } as unknown as IncomingMessage;
}

describe("clientIpFrom", () => {
  it("with trustedProxyHops 0, always uses the socket address and ignores X-Forwarded-For", () => {
    const req = fakeReq({ remoteAddress: "10.0.0.5", xff: "203.0.113.9" });
    expect(clientIpFrom(req, 0)).toBe("10.0.0.5");
  });

  it("with trustedProxyHops 0 and no socket address, falls back to 'unknown'", () => {
    const req = fakeReq({ xff: "203.0.113.9" });
    expect(clientIpFrom(req, 0)).toBe("unknown");
  });

  it("takes the entry one hop from the right, ignoring a spoofed leftmost entry (the header comment's own example)", () => {
    const req = fakeReq({ remoteAddress: "10.0.0.5", xff: "spoofed, 203.0.113.9" });
    expect(clientIpFrom(req, 1)).toBe("203.0.113.9");
  });

  it("takes the entry two hops from the right when trustedProxyHops is 2", () => {
    const req = fakeReq({ remoteAddress: "10.0.0.5", xff: "spoofed, 203.0.113.9, 10.1.1.1" });
    expect(clientIpFrom(req, 2)).toBe("203.0.113.9");
  });

  it("trims whitespace around comma-separated entries", () => {
    const req = fakeReq({ remoteAddress: "10.0.0.5", xff: "spoofed ,  203.0.113.9 " });
    expect(clientIpFrom(req, 1)).toBe("203.0.113.9");
  });

  it("falls back to the socket address when X-Forwarded-For is absent", () => {
    const req = fakeReq({ remoteAddress: "10.0.0.5" });
    expect(clientIpFrom(req, 1)).toBe("10.0.0.5");
  });

  it("falls back to the socket address when the header has fewer entries than trustedProxyHops", () => {
    const req = fakeReq({ remoteAddress: "10.0.0.5", xff: "203.0.113.9" });
    expect(clientIpFrom(req, 2)).toBe("10.0.0.5");
  });

  it("two distinct XFF client IPs resolve to two distinct addresses (independent rate-limit buckets)", () => {
    const reqA = fakeReq({ remoteAddress: "10.0.0.5", xff: "a, 203.0.113.1" });
    const reqB = fakeReq({ remoteAddress: "10.0.0.5", xff: "b, 203.0.113.2" });
    expect(clientIpFrom(reqA, 1)).not.toBe(clientIpFrom(reqB, 1));
  });

  it("uses the first value when X-Forwarded-For is duplicated across multiple headers (array form)", () => {
    const req = fakeReq({ remoteAddress: "10.0.0.5", xff: ["spoofed, 203.0.113.9", "ignored, 198.51.100.1"] });
    expect(clientIpFrom(req, 1)).toBe("203.0.113.9");
  });
});
