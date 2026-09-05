// App.tsx (WP7) is a router-library-free switch on `pathname` over a fixed
// set of known routes. This file is that switch's own dedicated test —
// every screen's own test file only proves the screen behaves correctly
// once mounted; nothing before this file proved App.tsx routes the RIGHT
// pathname to the RIGHT screen, or that an unknown path renders neither a
// crash nor one of the known screens.
//
// Every known screen fetches on mount via the shared `api/client.ts`, which
// falls back to the real global `fetch` when a screen isn't given
// `apiDeps` — and App.tsx never forwards `apiDeps` to the screens it
// renders (it has no such prop to forward). So every test here stubs
// global `fetch` with a promise that never resolves: enough to prevent a
// real network call/console error, while leaving each screen's
// synchronously-rendered heading (the thing being asserted on) unaffected.
//
// docs/specs/spec-connector-health.md Decision 4 /
// plan-deliver-connector-health.md WP1: every route now renders inside
// `AppShell`, the persistent nav/dashboard shell. This is the regression
// check WP1's own unit acceptance criterion is built around — every one of
// the four pre-existing screens (Members/API keys/License/Conflicts) below
// still renders its own unique heading unmodified when reached through the
// shell, and the shell's nav (Home/Members/API keys/License/Conflicts/
// Connectors) is present alongside it. `/admin` and `/admin/connectors`
// are two new known routes (WP1), both originally stubbed with an inline
// "Coming soon" `EmptyState`. WP2 replaced the `/admin/connectors` stub
// with the real `ConnectorsScreen`; WP4 (this change) replaces the
// `/admin` stub with the real `DashboardScreen`.
//
// This file previously asserted the *opposite* of several things below —
// "App.tsx has no nav/sidebar wrapper at all today" and "never renders a
// license... nav entry" — both true only before Decision 4. jsdom
// (this repo's `jsdom@30`) implements no `window.matchMedia`, so
// `AppShell` renders its default (desktop, `Navbar`-visible) layout in
// every test below without any stubbing.
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { App } from "./App";

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise<Response>(() => {})),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Headings unique to each of the pre-existing known screens, used to
 * assert exactly one screen rendered per route. */
const SCREEN_HEADINGS = {
  login: "Log in",
  members: "Members",
  apiKeys: "API keys",
  license: "License",
  conflicts: "Conflicts",
} as const;

function queryKnownScreenHeadings(): Record<keyof typeof SCREEN_HEADINGS, boolean> {
  return {
    login: screen.queryByRole("heading", { name: SCREEN_HEADINGS.login }) !== null,
    members: screen.queryByRole("heading", { name: SCREEN_HEADINGS.members }) !== null,
    apiKeys: screen.queryByRole("heading", { name: SCREEN_HEADINGS.apiKeys }) !== null,
    license: screen.queryByRole("heading", { name: SCREEN_HEADINGS.license, level: 1 }) !== null,
    conflicts: screen.queryByRole("heading", { name: SCREEN_HEADINGS.conflicts, level: 1 }) !== null,
  };
}

/** AppShell's eight nav items (docs/specs/spec-connector-health.md Decision
 * 4; "Single Sign-On" added by plan-sso-delivery.md Phase 3; "Confluence
 * export" added by plan-complete-wiki.md Phase 4), in the order they
 * render — present on every route, regardless of whether that route
 * matches a known screen. */
const NAV_LABELS = ["Home", "Members", "License", "Conflicts", "Connectors", "Single Sign-On", "Confluence export"] as const;

/** Asserts the shell's nav landmark is present with exactly the six known
 * items, and that `activeLabel` (if given) is the only one carrying
 * `aria-current="page"`. */
function expectShellNav(activeLabel: (typeof NAV_LABELS)[number] | undefined): void {
  const nav = screen.getByRole("navigation", { name: "Main" });
  for (const label of NAV_LABELS) {
    const item = screen.getByRole("link", { name: label });
    expect(nav).toContainElement(item);
    if (label === activeLabel) {
      expect(item).toHaveAttribute("aria-current", "page");
    } else {
      expect(item).not.toHaveAttribute("aria-current");
    }
  }
}

describe("App", () => {
  it("renders the login screen for /admin/login, with the shell's nav present but no item active", () => {
    render(<App pathname="/admin/login" />);

    expect(screen.getByRole("heading", { name: SCREEN_HEADINGS.login })).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: true,
      members: false,
      apiKeys: false,
      license: false,
      conflicts: false,
    });
    expectShellNav(undefined);
  });

  it("renders the members screen for /admin/members, with Members active in the shell's nav", () => {
    render(<App pathname="/admin/members" />);

    expect(screen.getByRole("heading", { name: SCREEN_HEADINGS.members })).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: true,
      apiKeys: false,
      license: false,
      conflicts: false,
    });
    expectShellNav("Members");
  });

  it("renders the api keys screen for /admin/api-keys", () => {
    render(<App pathname="/admin/api-keys" />);

    // The stubbed `fetch` above never resolves, so AppShell's own
    // session-role lookup never resolves either — its admin-only "API
    // keys" nav entry stays hidden (AppShell's own dedicated test proves
    // the gate itself; this is only a routing regression check).
    expect(screen.getByRole("heading", { name: SCREEN_HEADINGS.apiKeys })).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: true,
      license: false,
      conflicts: false,
    });
    expect(screen.queryByRole("link", { name: "API keys" })).not.toBeInTheDocument();
  });

  it("renders the license screen for /admin/license, with License active in the shell's nav", () => {
    render(<App pathname="/admin/license" />);

    expect(screen.getByRole("heading", { name: SCREEN_HEADINGS.license, level: 1 })).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: false,
      license: true,
      conflicts: false,
    });
    expectShellNav("License");
  });

  it("renders the conflicts screen for /admin/conflicts, with Conflicts active in the shell's nav", () => {
    render(<App pathname="/admin/conflicts" />);

    expect(screen.getByRole("heading", { name: SCREEN_HEADINGS.conflicts, level: 1 })).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: false,
      license: false,
      conflicts: true,
    });
    expectShellNav("Conflicts");
  });

  it("renders the real DashboardScreen for /admin, with Home active in the shell's nav (docs/specs/spec-connector-health.md Decision 5 — WP4)", () => {
    render(<App pathname="/admin" />);

    // The stubbed `fetch` above never resolves, so the screen is still in
    // its loading state — its own heading (synchronous, unlike the fetched
    // data) is enough to prove App.tsx routed to the real screen, not the
    // WP1 stub.
    expect(screen.getByRole("heading", { name: "Dashboard", level: 1 })).toBeInTheDocument();
    expect(screen.getByLabelText("Loading dashboard summary")).toBeInTheDocument();
    expect(screen.queryByText("Coming soon")).not.toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: false,
      license: false,
      conflicts: false,
    });
    expectShellNav("Home");
  });

  it("renders the real ConnectorsScreen for /admin/connectors, with Connectors active in the shell's nav (docs/specs/spec-connector-health.md Decision 1/2 — WP2)", () => {
    render(<App pathname="/admin/connectors" />);

    // The stubbed `fetch` above never resolves, so the screen is still in
    // its loading state — its own heading (synchronous, unlike the fetched
    // table rows) is enough to prove App.tsx routed to the real screen, not
    // the WP1 stub.
    expect(screen.getByRole("heading", { name: "Connectors", level: 1 })).toBeInTheDocument();
    expect(screen.queryByText("Coming soon")).not.toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: false,
      license: false,
      conflicts: false,
    });
    expectShellNav("Connectors");
  });

  it("renders the real ConfluencePagesScreen for /admin/confluence-pages, with Confluence Pages active in the shell's nav (docs/plans/plan-manage-confluence-index.md WP4)", () => {
    render(<App pathname="/admin/confluence-pages" />);

    // The stubbed `fetch` above never resolves, so the screen is still in
    // its loading state — its own heading (synchronous, unlike the fetched
    // report rows) is enough to prove App.tsx routed to the real screen.
    expect(screen.getByRole("heading", { name: "Confluence Pages", level: 1 })).toBeInTheDocument();
    expect(screen.getByLabelText("Loading Confluence pages")).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: false,
      license: false,
      conflicts: false,
    });
    expect(screen.getByRole("link", { name: "Confluence Pages" })).toHaveAttribute("aria-current", "page");
  });

  it("renders the real SsoSettingsScreen for /admin/sso, with Single Sign-On active in the shell's nav (plan-sso-delivery.md Phase 3)", () => {
    render(<App pathname="/admin/sso" />);

    // The stubbed `fetch` above never resolves, so the screen is still in
    // its loading state — its own heading (synchronous, unlike the fetched
    // config) is enough to prove App.tsx routed to the real screen.
    expect(screen.getByRole("heading", { name: "Single Sign-On", level: 1 })).toBeInTheDocument();
    expect(screen.getByLabelText("Loading SSO settings")).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: false,
      license: false,
      conflicts: false,
    });
    expectShellNav("Single Sign-On");
  });

  it("renders the real OAuthClientsScreen for /admin/oauth-clients (docs/plans/plan-oidc-machine-credentials.md Phase 4)", () => {
    render(<App pathname="/admin/oauth-clients" />);

    // The stubbed `fetch` above never resolves, so the screen is still in
    // its loading state, and AppShell's own session-role lookup never
    // resolves either — its admin-only nav entry stays hidden (AppShell's
    // own dedicated test proves the gate itself; this is only a routing
    // regression check).
    expect(screen.getByRole("heading", { name: "OAuth clients", level: 1 })).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: false,
      license: false,
      conflicts: false,
    });
    expect(screen.queryByRole("link", { name: "OAuth clients" })).not.toBeInTheDocument();
  });

  it("renders the real WikiExportSettingsScreen for /admin/wiki-export, with Confluence export active in the shell's nav (plan-complete-wiki.md Phase 4)", () => {
    render(<App pathname="/admin/wiki-export" />);

    // The stubbed `fetch` above never resolves, so the screen is still in
    // its loading state — its own heading (synchronous, unlike the fetched
    // session) is enough to prove App.tsx routed to the real screen.
    expect(screen.getByRole("heading", { name: "Confluence export", level: 1 })).toBeInTheDocument();
    expect(screen.getByLabelText("Loading Confluence export settings")).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: false,
      license: false,
      conflicts: false,
    });
    expectShellNav("Confluence export");
  });

  it("renders none of the known screens for an unrecognized path under /admin (the shell's nav still renders, with no item active)", () => {
    render(<App pathname="/admin/nonexistent" />);

    // The real fallback (App.tsx's `NotFoundPlaceholder`, a `<Heading>` with
    // no `as`, so it renders as a plain `div` with no accessible heading
    // role — asserted by text, not role, to match) — asserted on directly
    // rather than assumed, since a router-less switch could just as easily
    // render nothing at all for an unmatched case.
    expect(screen.getByText("Not found")).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: false,
      license: false,
      conflicts: false,
    });
    expectShellNav(undefined);
  });

  it("renders the shell (nav intact, no known screen) for a path that isn't under /admin at all", () => {
    render(<App pathname="/some-other-app/page" />);

    expect(screen.getByText("Not found")).toBeInTheDocument();
    expect(queryKnownScreenHeadings()).toEqual({
      login: false,
      members: false,
      apiKeys: false,
      license: false,
      conflicts: false,
    });
    // AppShell wraps every render unconditionally (Decision 4) — a path
    // outside /admin entirely still gets the shell, just no matched
    // screen content inside it. This SPA is only ever served under
    // /admin/* in production (docs/adr/0005), so this path is a defensive
    // default, not a real scenario.
    expectShellNav(undefined);
  });

  it("never leaks the word 'webhook' anywhere, on any route (the nav has no Webhook entry — Stage C is entirely absent, not just disabled)", () => {
    for (const pathname of ["/admin", "/admin/login", "/admin/members", "/admin/api-keys", "/admin/nonexistent"]) {
      const { unmount } = render(<App pathname={pathname} />);
      expect(screen.queryByText(/webhook/i)).not.toBeInTheDocument();
      expect(document.body.textContent).not.toMatch(/webhook/i);
      unmount();
    }
  });
});
