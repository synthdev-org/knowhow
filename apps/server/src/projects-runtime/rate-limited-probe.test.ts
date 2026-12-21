import { describe, expect, it } from "vitest";

import { RateLimitedSourceProbe } from "./rate-limited-probe.js";

const req = (tenantId: string) => ({ tenantId, source: "slack", target: {}, token: "x" });

describe("RateLimitedSourceProbe", () => {
  it("lets `limit` probes through per tenant per window, then answers unreachable without calling out", async () => {
    let calls = 0;
    let t = 0;
    const probe = new RateLimitedSourceProbe({ probe: async () => (calls++, "ok") }, () => t, 2, 1000);
    expect(await probe.probe(req("a"))).toBe("ok");
    expect(await probe.probe(req("a"))).toBe("ok");
    expect(await probe.probe(req("a"))).toBe("unreachable");
    expect(calls).toBe(2);
    expect(await probe.probe(req("b"))).toBe("ok");
    t = 1000;
    expect(await probe.probe(req("a"))).toBe("ok");
  });
});
