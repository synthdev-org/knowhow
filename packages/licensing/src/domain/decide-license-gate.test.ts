// Unit tests for the shared valid/warning/disabled/error branch (rule-testing
// rule 1) — pins the one behavior both mcp-server/ and wiki/'s own gate
// wrappers rely on structurally.

import { describe, expect, it } from "vitest";

import { decideLicenseGateOutcome } from "./decide-license-gate.js";

describe("decideLicenseGateOutcome", () => {
  it("returns 'valid' when the license status is valid", () => {
    expect(decideLicenseGateOutcome({ ok: true, status: { state: "valid" } })).toEqual({ kind: "valid" });
  });

  it("returns 'warning' with the reason and disablesAt when the license status is warning", () => {
    const notValidSince = new Date("2026-06-01T00:00:00Z");
    const disablesAt = new Date("2026-07-01T00:00:00Z");

    expect(
      decideLicenseGateOutcome({ ok: true, status: { state: "warning", reason: "trial_expired", notValidSince, disablesAt } }),
    ).toEqual({ kind: "warning", reason: "trial_expired", disablesAt });
  });

  it("returns 'disabled' with the reason when the license status is disabled", () => {
    const notValidSince = new Date("2026-06-01T00:00:00Z");

    expect(decideLicenseGateOutcome({ ok: true, status: { state: "disabled", reason: "revoked", notValidSince } })).toEqual({
      kind: "disabled",
      reason: "revoked",
    });
  });

  it("returns 'error', without fabricating a reason, when the outcome itself was not ok", () => {
    expect(decideLicenseGateOutcome({ ok: false })).toEqual({ kind: "error" });
  });
});
