import { isIP } from "node:net";
import { describe, expect, it } from "vitest";

import { isIpAddress } from "./ip-address.js";

const ACCEPTED = [
  "0.0.0.0", "1.2.3.4", "255.255.255.255", "10.0.0.1",
  "::", "::1", "1::", "1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7::", "::2:3:4:5:6:7:8", "1::8", "2001:db8::ff00:42:8329", "FE80::1", "fe80::1%eth0", "fe80::1%1",
  "::1.2.3.4", "::ffff:1.2.3.4", "64:ff9b::192.0.2.33", "1:2:3:4:5:6:1.2.3.4", "1:2:3:4:5::1.2.3.4",
];
const REJECTED = [
  "", " ", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.256", "01.2.3.4", "1.2.3.04", "001.2.3.4", "1.2.3.-4", "1.2.3.4 ", " 1.2.3.4", "1..2.3", "a.b.c.d", "1.2.3.4/24", "1.2.3.4:80",
  ":", ":::", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7:8::", "::1::2", ":1::2", "1::2:", "1:2:3:4:5:6:7:8:", "12345::1", "g::1", "1::g", "::1.2.3", "::1.2.3.256", "::01.2.3.4", "1.2.3.4::1", "1.2.3.4::", "1::2.3.4.5::", "::1.2.3.4:5", "1:2:3:4:5:6:7:1.2.3.4",
  "::1%", "::1%eth 0", "::1%a_b", "[::1]", "::ffff:1.2.3.4.5", "1:2:3:4:5:6:7:8%",
  "1".repeat(46), `${"1:".repeat(22)}1`, "::1%" + "a".repeat(60),
  "0x7f.0.0.1", "127.1", "2130706433", "1e3.0.0.1", "+1.2.3.4", "١.٢.٣.٤",
];

describe("isIpAddress", () => {
  it.each(ACCEPTED)("accepts %s", (s) => {
    expect(isIpAddress(s)).toBe(true);
  });

  it.each(REJECTED)("rejects %j", (s) => {
    expect(isIpAddress(s)).toBe(false);
  });

  it("agrees with node:net isIP on every listed form, and on a swept set of generated strings (test-only comparison)", () => {
    const alphabet = ["0", "1", "9", "25", "255", "256", "a", "F", "g", ":", "::", ".", "%", "e", "-"];
    const mismatches: string[] = [];
    const check = (s: string): void => {
      if (s.length <= 45 && isIpAddress(s) !== (isIP(s) !== 0)) mismatches.push(s);
    };
    for (const s of [...ACCEPTED, ...REJECTED]) if (s.length <= 45) check(s);
    // Every string of up to 5 tokens from the alphabet, plus the same tokens wrapped around a valid IPv6 / IPv4 stem.
    const walk = (prefix: string, depth: number): void => {
      check(prefix);
      check(`1:2:3:4:${prefix}`);
      check(`::${prefix}`);
      check(`${prefix}.1.1`);
      if (depth === 0) return;
      for (const t of alphabet) walk(prefix + t, depth - 1);
    };
    walk("", 4);

    expect(mismatches).toEqual([]);
  });
});
