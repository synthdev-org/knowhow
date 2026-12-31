// lexlegis law (low level, pure): the audit action string the host derives from a request line (spec: docs/tenant-guides/audit-export.md).
// Over any method and any path built from hostile and ordinary segments:
//  - it never throws and always answers `<VERB> /...` from a CLOSED charset (A-Z a-z / : - and one space), at most 128 chars, so a hostile path
//    can never put a newline, quote, markup or non-ASCII text into an export or SIEM line;
//  - applying it to its own path part again changes nothing (idempotent);
//  - an id-shaped or caller-controlled segment never survives: a segment is kept only if it is a word of the accounts route vocabulary (so a lowercase
//    slug the caller chose, such as a connector or note name, becomes `:id` like any other), every vocabulary word is kept, and every uuid is lifted
//    into targetIds (lowercased, at most 4) while the action carries `:id` instead;
//  - the query string and fragment are not part of a pathname and so cannot reach the action (a `?` or `#` inside a segment becomes `:id`);
//  - eventOutcome is total and splits the status line exactly as documented.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { AUDIT_ROUTE_WORDS, eventOutcome, normaliseAuditAction } from "../packages/accounts/src/domain/audit-event.ts";

const UUID_A = "3f2a9c1e-8b7d-4e5f-9a10-1234567890ab";
const UUID_B = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE";
const SEGMENTS = [
  "api", "accounts", "api-keys", "revoke", "my-connector", "secret-note", "members", UUID_A, UUID_B, "42", "deadbeef", "0123456789abcdef0123456789abcdef", "a".repeat(32), "a".repeat(33), "x".repeat(300),
  "note\nkey", "q\"uote", "<script>alert(1)</script>", "caf\u00e9", "\u202e", "a%2Fb", "%0d%0a", "a?b=c", "a#frag", "ab_cd", "UPPER", ":id", "..", ".", " ", "", "\u0000", "a b", "'; DROP TABLE x;--",
];
// Enough uuid-shaped segments in one path to pass the cap of four lifted ids.
const ID_SEGMENTS = [UUID_A, UUID_B, "3f2a9c1e-8b7d-4e5f-9a10-1234567890ac", "api"];
const METHODS = ["POST", "PUT", "PATCH", "DELETE", "post", "GET", "PROPFIND", "", "P\nOST", "POST /x"];
const SEPARATORS = ["/", "//", "/./"];
const CLOSED = /^[A-Za-z]+ \/[A-Za-z/:-]*$/;

class AuditActionNormaliseLaw extends Law {
  violations: string[] = [];
  given() {
    this.violations = [];
  }
  actions() {
    return [
      action("normalise", { method: Gen.choice(METHODS), a: Gen.choice(SEGMENTS), b: Gen.choice(SEGMENTS), c: Gen.choice(SEGMENTS), d: Gen.choice(ID_SEGMENTS), e: Gen.choice(ID_SEGMENTS), f: Gen.choice(ID_SEGMENTS), g: Gen.choice(ID_SEGMENTS), sep: Gen.choice(SEPARATORS), trailing: Gen.bool(), noise: Gen.string() }, (i) => {
        const path = `/${[i.a, i.b, i.c, i.d, i.e, i.f, i.g, i.noise].join(i.sep)}${i.trailing ? "/" : ""}`;
        const label = JSON.stringify([i.method, path]);
        let out: ReturnType<typeof normaliseAuditAction>;
        try {
          out = normaliseAuditAction(i.method, path);
        } catch (e) {
          this.violations.push(`${label} threw ${String(e)}`);
          return;
        }
        if (!CLOSED.test(out.action)) this.violations.push(`${label} left the closed charset: ${JSON.stringify(out.action)}`);
        if (out.action.length > 128) this.violations.push(`${label} is ${out.action.length} chars`);
        const [verb, ...rest] = out.action.split(" ");
        if (!["POST", "PUT", "PATCH", "DELETE", "OTHER"].includes(verb ?? "")) this.violations.push(`${label} gave verb ${verb}`);
        // Idempotent: feeding the output path back yields the same action.
        const again = normaliseAuditAction(verb === "OTHER" ? "GET" : (verb ?? ""), rest.join(" "));
        if (verb !== "OTHER" && again.action !== out.action) this.violations.push(`${label} is not idempotent: ${out.action} -> ${again.action}`);
        // Ids never survive: no kept segment is a uuid, a number, hex with a digit, or longer than 32 chars.
        for (const seg of rest.join(" ").split("/").filter((s) => s !== "" && s !== ":id")) {
          if (!AUDIT_ROUTE_WORDS.has(seg)) this.violations.push(`${label} kept segment ${JSON.stringify(seg)}`);
        }
        if (out.targetIds.length > 4) this.violations.push(`${label} lifted ${out.targetIds.length} ids`);
        for (const id of out.targetIds) {
          if (id !== id.toLowerCase() || !/^[0-9a-f-]{36}$/.test(id)) this.violations.push(`${label} lifted a malformed id ${id}`);
          if (out.action.includes(id)) this.violations.push(`${label} left the id in the action`);
        }
        // A uuid segment, if present and within the first four, was lifted.
        const segs = path.split("/").filter((s) => s !== "");
        const uuids = segs.filter((s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s));
        if (out.targetIds.length !== Math.min(4, uuids.length)) this.violations.push(`${label} lifted ${out.targetIds.length} of ${uuids.length} uuids`);
      }),
      action("vocabulary", { a: Gen.choice([...AUDIT_ROUTE_WORDS]), b: Gen.choice([...AUDIT_ROUTE_WORDS]), slug: Gen.choice(["my-connector", "secret-note", "zzz", "revoke", "tenant-acme"]) }, ({ a, b, slug }) => {
        const known = normaliseAuditAction("POST", `/${a}/${b}`).action;
        if (known !== `POST /${a}/${b}`) this.violations.push(`vocabulary words were not kept: ${known}`);
        const unknown = normaliseAuditAction("POST", `/${a}/${slug}`).action;
        if (unknown !== `POST /${a}/:id`) this.violations.push(`unknown word ${slug} survived: ${unknown}`);
      }),
      action("outcome", { status: Gen.int(-5, 700) }, ({ status }) => {
        const o = eventOutcome(status);
        const expected = status >= 200 && status < 400 ? "success" : status === 401 || status === 403 ? "denied" : "failed";
        if (o !== expected) this.violations.push(`status ${status} gave ${o}`);
      }),
    ];
  }
  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new AuditActionNormaliseLaw());
