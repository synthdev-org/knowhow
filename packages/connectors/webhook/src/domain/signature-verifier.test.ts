// Unit test for verifyWebhookSignature — pure function, no I/O
// (docs/plans/plan-webhook-completion.md Phase 2 Tests).

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import { verifyWebhookSignature } from "./signature-verifier.js";

const SECRET = "a-very-secret-signing-key-value";
const BODY = '{"data":{"id":"1"}}';
const NOW = new Date("2026-08-05T12:00:00.000Z");
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000);
const TOLERANCE = 300;

function signedHeader(secret: string, tsSeconds: number, body: string): string {
  const digest = createHmac("sha256", secret).update(`${tsSeconds}.${body}`).digest("hex");
  return `t=${tsSeconds},v1=${digest}`;
}

describe("verifyWebhookSignature", () => {
  it("passes for a valid signature within tolerance", () => {
    const header = signedHeader(SECRET, NOW_SECONDS, BODY);

    const outcome = verifyWebhookSignature(SECRET, header, BODY, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: true });
  });

  it("fails with signature_invalid for the wrong secret", () => {
    const header = signedHeader("a-completely-different-secret-x", NOW_SECONDS, BODY);

    const outcome = verifyWebhookSignature(SECRET, header, BODY, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: false, reason: "signature_invalid" });
  });

  it("fails with signature_invalid when the body is tampered after signing", () => {
    const header = signedHeader(SECRET, NOW_SECONDS, BODY);

    const outcome = verifyWebhookSignature(SECRET, header, `${BODY}tampered`, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: false, reason: "signature_invalid" });
  });

  it("fails with signature_invalid when the timestamp in the header is tampered (digest no longer matches)", () => {
    const header = signedHeader(SECRET, NOW_SECONDS, BODY);
    const tamperedTimestamp = `t=${NOW_SECONDS + 1},v1=${header.split("v1=")[1]}`;

    const outcome = verifyWebhookSignature(SECRET, tamperedTimestamp, BODY, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: false, reason: "signature_invalid" });
  });

  it("passes exactly at the tolerance boundary", () => {
    const tsSeconds = NOW_SECONDS - TOLERANCE;
    const header = signedHeader(SECRET, tsSeconds, BODY);

    const outcome = verifyWebhookSignature(SECRET, header, BODY, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: true });
  });

  it("fails with signature_stale one second past the tolerance boundary", () => {
    const tsSeconds = NOW_SECONDS - TOLERANCE - 1;
    const header = signedHeader(SECRET, tsSeconds, BODY);

    const outcome = verifyWebhookSignature(SECRET, header, BODY, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: false, reason: "signature_stale" });
  });

  it("fails with signature_stale for a timestamp too far in the future too (not just the past)", () => {
    const tsSeconds = NOW_SECONDS + TOLERANCE + 1;
    const header = signedHeader(SECRET, tsSeconds, BODY);

    const outcome = verifyWebhookSignature(SECRET, header, BODY, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: false, reason: "signature_stale" });
  });

  it("fails with signature_missing when the header is undefined", () => {
    const outcome = verifyWebhookSignature(SECRET, undefined, BODY, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: false, reason: "signature_missing" });
  });

  it("fails with signature_missing when the header is an empty string", () => {
    const outcome = verifyWebhookSignature(SECRET, "", BODY, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: false, reason: "signature_missing" });
  });

  it.each(["not-shaped-at-all", "t=abc,v1=deadbeef", "t=123", "v1=deadbeef", "t=123,v1=not-hex-zzz"])(
    "fails with signature_invalid for a malformed header: %s",
    (header) => {
      const outcome = verifyWebhookSignature(SECRET, header, BODY, TOLERANCE, NOW);

      expect(outcome).toEqual({ ok: false, reason: "signature_invalid" });
    },
  );

  it("accepts an uppercase hex digest (case-insensitive on v1)", () => {
    const digest = createHmac("sha256", SECRET).update(`${NOW_SECONDS}.${BODY}`).digest("hex");
    const uppercased = `t=${NOW_SECONDS},v1=${digest.toUpperCase()}`;

    const outcome = verifyWebhookSignature(SECRET, uppercased, BODY, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: true });
  });

  it("fails with signature_invalid for a miscased t=/v1= prefix (case-insensitivity applies only to the hex digest)", () => {
    const header = signedHeader(SECRET, NOW_SECONDS, BODY);
    const miscasedPrefix = header.replace("t=", "T=").replace("v1=", "V1=");

    const outcome = verifyWebhookSignature(SECRET, miscasedPrefix, BODY, TOLERANCE, NOW);

    expect(outcome).toEqual({ ok: false, reason: "signature_invalid" });
  });
});
