import { describe, expect, it } from "vitest";

import { decideLicenseGate } from "./license-gate.js";

describe("decideLicenseGate", () => {
  it("serves normally when the license status is valid", () => {
    expect(decideLicenseGate({ ok: true, status: { state: "valid" } })).toEqual({ kind: "serve" });
  });

  it("serves with a warning payload when the license status is warning", () => {
    const notValidSince = new Date("2026-06-01T00:00:00Z");
    const disablesAt = new Date("2026-07-01T00:00:00Z");
    expect(
      decideLicenseGate({
        ok: true,
        status: { state: "warning", reason: "trial_expired", notValidSince, disablesAt },
      }),
    ).toEqual({ kind: "serve_with_warning", reason: "trial_expired", disablesAt });
  });

  it("refuses with LICENSE_INVALID semantics when the license status is disabled", () => {
    const notValidSince = new Date("2026-06-01T00:00:00Z");
    expect(
      decideLicenseGate({
        ok: true,
        status: { state: "disabled", reason: "revoked", notValidSince },
      }),
    ).toEqual({ kind: "refuse_license_invalid", reason: "revoked" });
  });

  it("refuses distinctly (refuse_error) when getStatus threw rather than resolving disabled", () => {
    expect(decideLicenseGate({ ok: false })).toEqual({ kind: "refuse_error" });
  });
});
