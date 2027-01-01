// lexlegis law (low level, pure): what the host accepts before it calls the audit plugin (docs/tenant-guides/audit-export.md; contract.ts).
// Every input is composed from labelled pieces (each piece has an expected verdict written here, not derived from the schema), so a field that is
// loosened or tightened shows up as a disagreement, and a bad piece cannot hide behind another bad piece:
//  - SIEM config: https URL of at most 2048 chars (no other scheme, no empty host, no whitespace or control character anywhere), HMAC secret 16..256 chars, bearer token absent or 1..512 chars,
//    `enabled` a real boolean, no field missing, no extra field (a `tenantId` or `admin` is refused, strict body);
//  - retention: an integer from 30 to 3650 days or null (forever); anything else, extra keys and non-object bodies are refused, so the 30-day floor and
//    the 3650-day ceiling hold at the route as well as in the schema constants;
//  - events query: `from` and `to` are real UTC instants in `YYYY-MM-DDTHH:MM:SS[.fff]Z` form (a date that does not exist, a 24:00 hour, an offset, a date
//    only, four fraction digits are refused), `from` may not be after `to`, a cursor is 1..512 chars, `limit` is an integer from 1 to 1000 and defaults to 200;
//  - the constants the docs state are the constants in force.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import {
  AUDIT_EVENTS_DEFAULT_LIMIT,
  AUDIT_EVENTS_MAX_LIMIT,
  AUDIT_RETENTION_MAX_DAYS,
  AUDIT_RETENTION_MIN_DAYS,
  auditEventsQuerySchema,
  auditRetentionRequestSchema,
  auditSiemRequestSchema,
} from "../packages/accounts/src/adapters/http/contract.ts";

type Piece<T> = readonly [T, boolean];
const url = (suffix: string) => `https://siem.example/${suffix}`;
const URLS: Array<Piece<unknown>> = [
  ["https://siem.example/in", true], ["https://siem.example", true], ["HTTPS://SIEM.EXAMPLE/IN", true], ["https://siem.example:8443/in?x=1", true], ["https://u:p@siem.example/in", true], ["https://[::1]/in", true],
  [url("a".repeat(2048 - url("").length)), true], [url("a".repeat(2049 - url("").length)), false],
  ["http://siem.example/in", false], ["ftp://siem.example/in", false], ["javascript:alert(1)", false], ["file:///etc/passwd", false], ["//siem.example/in", false], ["siem.example/in", false],
  ["https://", false], ["", false], [" https://siem.example/in", false], ["https://siem.example/in ", false], ["https://siem.example/in\n", false], ["https://siem.exa\tmple/in", false], ["https://siem.example/\u0000in", false], ["https://siem.example/\u007fin", false], ["https://siem example/in", false], [null, false], [42, false], [undefined, false], [["https://siem.example"], false],
];
const SECRETS: Array<Piece<unknown>> = [
  ["s".repeat(16), true], ["s".repeat(15), false], ["s".repeat(256), true], ["s".repeat(257), false], ["", false], ["\u00e9".repeat(16), true], [" ".repeat(16), true],
  [null, false], [123456789012345678, false], [undefined, false],
];
const BEARERS: Array<Piece<unknown>> = [[undefined, true], ["b", true], ["b".repeat(512), true], ["b".repeat(513), false], ["", false], [null, false], [7, false]];
const ENABLED: Array<Piece<unknown>> = [[true, true], [false, true], ["true", false], [1, false], [null, false], [undefined, false]];
const EXTRAS: Array<Piece<Record<string, unknown>>> = [[{}, true], [{ tenantId: "tenant-b" }, false], [{ admin: true }, false], [{ __proto__x: 1 }, false]];

const DAYS: Array<Piece<unknown>> = [
  [null, true], [30, true], [31, true], [365, true], [3649, true], [3650, true], [29, false], [0, false], [-1, false], [3651, false], [1.5, false], [30.0001, false],
  [Number.NaN, false], [Number.POSITIVE_INFINITY, false], ["30", false], [true, false], [[30], false], [{}, false], [undefined, false],
];
const BODIES: Array<Piece<(days: unknown) => unknown>> = [
  [(d) => ({ days: d }), true], [(d) => ({ days: d, tenantId: "tenant-b" }), false], [(d) => ({ ...(d === undefined ? {} : { days: d }), force: true }), false], [() => null, false], [() => "30", false], [() => [], false], [() => undefined, false],
];

const INSTANTS: Array<Piece<string | undefined>> = [
  [undefined, true], ["2026-01-01T00:00:00Z", true], ["2026-01-01T00:00:00.1Z", true], ["2026-12-31T23:59:59.999Z", true], ["2024-02-29T12:00:00Z", true],
  ["2026-02-30T00:00:00Z", false], ["2026-02-29T00:00:00Z", false], ["2026-04-31T00:00:00Z", false], ["2026-13-01T00:00:00Z", false], ["2026-00-10T00:00:00Z", false], ["2026-01-01T24:00:00Z", false],
  ["2026-01-01T25:00:00Z", false], ["2026-01-01T00:60:00Z", false], ["2026-01-01T00:00:60Z", false], ["2026-01-01T00:00:00.1234Z", false], ["2026-01-01T00:00:00+00:00", false],
  ["2026-01-01T00:00:00", false], ["2026-01-01", false], ["2026-01-01 00:00:00Z", false], ["2026-01-01T00:00Z", false], ["yesterday", false], ["", false], ["2026-01-01T00:00:00z", false],
];
const LIMITS: Array<Piece<string | undefined>> = [
  [undefined, true], ["1", true], ["200", true], ["1000", true], ["0", false], ["1001", false], ["-1", false], ["1.5", false], ["abc", false], ["", false], ["NaN", false], ["Infinity", false], ["10 0", false],
];
const CURSORS: Array<Piece<string | undefined>> = [[undefined, true], ["c1", true], ["x".repeat(512), true], ["x".repeat(513), false], ["", false]];

const ms = (s: string | undefined) => (s === undefined ? undefined : Date.parse(s));

class AuditConfigValidationLaw extends Law {
  violations: string[] = [];
  given() { this.violations = []; }

  actions() {
    const pick = <T>(list: Array<Piece<T>>) => Gen.int(0, list.length - 1);
    return [
      action("siem", { u: pick(URLS), s: pick(SECRETS), b: pick(BEARERS), e: pick(ENABLED), x: pick(EXTRAS), dropKey: Gen.choice([-1, -1, -1, 0, 1, 3]) }, (i) => {
        const [u, uOk] = URLS[i.u]!; const [s, sOk] = SECRETS[i.s]!; const [b, bOk] = BEARERS[i.b]!; const [e, eOk] = ENABLED[i.e]!; const [x, xOk] = EXTRAS[i.x]!;
        const body: Record<string, unknown> = { url: u, hmacSecret: s, enabled: e, ...x };
        if (b !== undefined) body.bearerToken = b;
        const keys = ["url", "hmacSecret", "bearerToken", "enabled"];
        const dropped = i.dropKey >= 0 ? keys[i.dropKey] : undefined;
        if (dropped !== undefined) delete body[dropped];
        // A missing url, secret or enabled is refused; a missing bearer token is fine, and a dropped bearer token takes its own bad value with it.
        const want = uOk && sOk && eOk && xOk && (dropped === undefined ? bOk : dropped === "bearerToken");
        const got = auditSiemRequestSchema.safeParse(body).success;
        if (got !== want) this.violations.push(`siem ${JSON.stringify({ u: String(u).slice(0, 60), s: typeof s === "string" ? s.length : s, b: typeof b === "string" ? b.length : b, e, x, dropped })}: accepted=${got}, expected ${want}`);
      }),
      action("retention", { d: pick(DAYS), body: pick(BODIES) }, (i) => {
        const [d, dOk] = DAYS[i.d]!; const [mk, bOk] = BODIES[i.body]!;
        const raw = mk(d);
        const want = bOk && dOk;
        const got = auditRetentionRequestSchema.safeParse(raw).success;
        if (got !== want) this.violations.push(`retention days=${String(d)} body#${i.body}: accepted=${got}, expected ${want}`);
      }),
      action("query", { from: pick(INSTANTS), to: pick(INSTANTS), limit: pick(LIMITS), cursor: pick(CURSORS) }, (i) => {
        const [from, fOk] = INSTANTS[i.from]!; const [to, tOk] = INSTANTS[i.to]!; const [limit, lOk] = LIMITS[i.limit]!; const [cursor, cOk] = CURSORS[i.cursor]!;
        const ordered = !(fOk && tOk && from !== undefined && to !== undefined) || ms(from)! <= ms(to)!;
        const want = fOk && tOk && lOk && cOk && ordered;
        const parsed = auditEventsQuerySchema.safeParse({ from, to, cursor, limit });
        if (parsed.success !== want) this.violations.push(`query ${JSON.stringify({ from, to, limit, cursor: cursor?.length })}: accepted=${parsed.success}, expected ${want}`);
        if (parsed.success) {
          const expectedLimit = limit === undefined ? AUDIT_EVENTS_DEFAULT_LIMIT : Number(limit);
          if (parsed.data.limit !== expectedLimit) this.violations.push(`query limit ${String(limit)} became ${parsed.data.limit}`);
        }
      }),
      action("constants", {}, () => {
        if (AUDIT_RETENTION_MIN_DAYS !== 30 || AUDIT_RETENTION_MAX_DAYS !== 3650) this.violations.push(`retention bounds are ${AUDIT_RETENTION_MIN_DAYS}..${AUDIT_RETENTION_MAX_DAYS}, the guide says 30..3650`);
        if (AUDIT_EVENTS_DEFAULT_LIMIT !== 200 || AUDIT_EVENTS_MAX_LIMIT !== 1000) this.violations.push(`limits are ${AUDIT_EVENTS_DEFAULT_LIMIT}/${AUDIT_EVENTS_MAX_LIMIT}`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new AuditConfigValidationLaw());
