import { describe, expect, it } from "vitest";

import { decideWikiLicenseGate } from "./license-gate.js";

describe("decideWikiLicenseGate", () => {
  it("renders normally, unchanged, when the license is valid", () => {
    const decision = decideWikiLicenseGate({ ok: true, status: { state: "valid" } });

    expect(decision).toEqual({ kind: "render" });
  });

  it("renders with a banner naming the reason and disable date when the license is in its warning window", () => {
    const disablesAt = new Date("2026-09-01T00:00:00.000Z");
    const decision = decideWikiLicenseGate({
      ok: true,
      status: { state: "warning", reason: "expired", notValidSince: new Date("2026-08-01T00:00:00.000Z"), disablesAt },
    });

    expect(decision).toEqual({ kind: "render_with_banner", reason: "expired", disablesAt });
  });

  it("refuses with a static page naming the reason, and makes no WikiContent call, when the license is disabled", () => {
    const decision = decideWikiLicenseGate({
      ok: true,
      status: { state: "disabled", reason: "subscription_lapsed", notValidSince: new Date("2026-07-01T00:00:00.000Z") },
    });

    expect(decision).toEqual({ kind: "refuse_static_page", reason: "subscription_lapsed" });
  });

  it("refuses with the error variant, without fabricating a reason, when getStatus itself failed", () => {
    const decision = decideWikiLicenseGate({ ok: false });

    expect(decision).toEqual({ kind: "refuse_error" });
  });
});
