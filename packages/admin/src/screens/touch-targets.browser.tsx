// spec-sso.md acceptance 7: at the 768px breakpoint every control on the login
// screen and the SSO panel is at least 44x44px.
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";

import { ConventionRulesScreen } from "./convention-rules/ConventionRulesScreen";
import { LoginScreen } from "./login/LoginScreen";
import { SsoSettingsPanel } from "./sso/SsoSettingsPanel";
import "../styles.css";

beforeEach(() => page.viewport(768, 1024));
afterEach(cleanup);

function show(ui: ReactElement) {
  return render(<div data-ds="knowhow">{ui}</div>);
}

/** Every control that is too small. A control inside a `<label>` is hit through the label. */
function tooSmall(): string[] {
  const controls = [...document.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [role=button], [role=tab]")];
  expect(controls.length).toBeGreaterThan(0);
  return controls.flatMap((control) => {
    const { width, height } = (control.closest("label") ?? control).getBoundingClientRect();
    const name = control.textContent || control.getAttribute("aria-labelledby") || control.tagName;
    return width >= 44 && height >= 44 ? [] : [`${name} ${Math.round(width)}x${Math.round(height)}`];
  });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("login screen touch targets", () => {
  async function login(loginMethod: () => Response) {
    const user = userEvent.setup();
    const fetchImpl = async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/csrf")) return json(200, { csrfToken: "t" });
      if (String(url).endsWith("/install")) return json(200, { claimed: true, signupEnabled: true });
      return loginMethod();
    };
    show(<LoginScreen apiDeps={{ fetchImpl }} navigate={() => {}} locationSearch="" />);
    await screen.findByLabelText("Email");
    expect(tooSmall()).toEqual([]);
    await user.type(screen.getByLabelText("Email"), "a@acme.com");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    return user;
  }

  const sso = () => json(200, { method: "sso", startUrl: "https://idp.example.com", passwordAllowed: true });

  it("email and password steps", async () => {
    await login(() => json(200, { method: "password" }));
    await screen.findByLabelText("Password");

    expect(tooSmall()).toEqual([]);
  });

  it("choice step, and the password step reached from it", async () => {
    const user = await login(sso);
    const usePassword = await screen.findByRole("button", { name: "Use password instead" });
    expect(tooSmall()).toEqual([]);

    await user.click(usePassword);
    await screen.findByRole("button", { name: "Use single sign-on instead" });
    expect(tooSmall()).toEqual([]);
  });

  it("error with a retry", async () => {
    await login(() => {
      throw new TypeError("offline");
    });
    await screen.findByRole("button", { name: "Try again" });

    expect(tooSmall()).toEqual([]);
  });
});

describe("SSO panel touch targets", () => {
  const props = {
    loading: false,
    error: null,
    onRetry: () => {},
    oidcConfig: {
      id: "oidc-1",
      issuer: "https://issuer.example.com",
      clientId: "client-abc",
      allowedEmailDomain: "acme.com",
      ssoEnforced: false,
      status: "active" as const,
      hasBeenUsedSuccessfully: true,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
    },
    isAdmin: true,
    saving: false,
    saveError: null,
    onSave: () => {},
    toast: null,
  };

  it("form, enforcement switch and save retry", () => {
    show(<SsoSettingsPanel {...props} saveError="Could not save." />);

    expect(tooSmall()).toEqual([]);
  });

  it("load error", () => {
    show(<SsoSettingsPanel {...props} error="Could not load." />);

    expect(tooSmall()).toEqual([]);
  });
});

describe("convention rules queue touch targets", () => {
  it("tabs, profile select, row actions and bulk approve", async () => {
    const rule = (id: string, sourceClass: string) => ({
      ruleId: id, profileId: "acme/app@main", text: `Rule ${id} must hold.`, path: "x.md", startLine: 1, endLine: 1, sourceClass, unitKind: "sentence", modal: "must",
      enforcement: "documented", gateLinks: [], evidence: [], alsoIn: [], injectionLike: false, status: "pending", firstSeenAt: "", lastVerifiedAt: "", decidedBy: null, decidedAt: null,
    });
    const fetchImpl = async (url: RequestInfo | URL) =>
      String(url).endsWith("/session") ? json(200, { userId: "u", tenantId: "t", role: "admin" }) : json(200, { rules: [rule("a", "eslint"), rule("b", "adr")], nextCursor: null });
    const user = userEvent.setup();
    show(<ConventionRulesScreen apiDeps={{ fetchImpl }} />);
    await screen.findAllByTestId("rule-row");
    await user.selectOptions(screen.getByLabelText("Profile"), "acme/app@main");
    await screen.findByRole("button", { name: /Approve all/ });

    expect(tooSmall()).toEqual([]);
  });
});
