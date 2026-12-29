// AppShell.tsx's own test — the nav's `aria-current` wiring, the skip
// link, keyboard reachability, and the below-768px Sheet collapse. Every
// existing screen still rendering *through* the shell unmodified is
// App.test.tsx's job (a regression check against those screens' own
// suites), not this file's — this file only proves the shell itself.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "./AppShell";

function sessionResponse(role: "admin" | "member"): Response {
  return new Response(JSON.stringify({ userId: "u1", tenantId: "t1", role }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** jsdom (this repo's `jsdom@30`, verified against the installed package)
 * implements no `window.matchMedia` at all — every test exercising the
 * shell's breakpoint logic must supply one. Tests that don't call this
 * rely on `AppShell`'s own "no matchMedia → desktop" fallback. */
function stubMatchMedia(matches: boolean): void {
  const mediaQueryList = {
    matches,
    media: "(max-width: 768px)",
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => true,
  } as unknown as MediaQueryList;
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue(mediaQueryList));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const NAV_LABELS = [
  "Home",
  "Projects",
  "Connectors",
  "Confluence Pages",
  "Conflicts",
  "Confluence export",
  "Indexing features",
  "LLM enrichment policy",
  "LLM Usage",
  "Members",
] as const;

describe("AppShell", () => {
  describe("aria-current", () => {
    it("marks only the active SidebarItem with aria-current='page'", () => {
      render(
        <AppShell pathname="/admin/connectors">
          <div>content</div>
        </AppShell>,
      );

      expect(screen.getByRole("link", { name: "Connectors" })).toHaveAttribute("aria-current", "page");
      for (const label of NAV_LABELS.filter((label) => label !== "Connectors")) {
        expect(screen.getByRole("link", { name: label })).not.toHaveAttribute("aria-current");
      }
    });

    it("marks no SidebarItem active for a route with no matching nav entry", () => {
      render(
        <AppShell pathname="/admin/nowhere">
          <div>content</div>
        </AppShell>,
      );

      for (const label of NAV_LABELS) {
        expect(screen.getByRole("link", { name: label })).not.toHaveAttribute("aria-current");
      }
    });
  });

  describe("groups", () => {
    it("files each nav link under its group heading, leaving Home ungrouped", () => {
      render(
        <AppShell pathname="/admin">
          <div>content</div>
        </AppShell>,
      );

      const names = (group: string) =>
        within(screen.getByRole("group", { name: group }))
          .getAllByRole("link")
          .map((link) => link.textContent);
      expect(names("Content")).toEqual(["Projects", "Connectors", "Confluence Pages", "Conflicts", "Confluence export"]);
      expect(names("Indexing")).toEqual(["Indexing features", "LLM enrichment policy", "LLM Usage"]);
      expect(names("Access")).toEqual(["Members"]);
      expect(screen.getByRole("link", { name: "Home" }).closest('[role="group"]')).toBeNull();
    });
  });

  describe("sign out", () => {
    // Answers GET /session and POST /logout separately.
    const fetchWithLogout = (logoutStatus: number) =>
      vi.fn((url: RequestInfo | URL) =>
        Promise.resolve(
          String(url).endsWith("/logout") ? new Response(null, { status: logoutStatus }) : sessionResponse("member"),
        ),
      );

    const renderShell = (logoutStatus: number, navigate: (path: string) => void, pathname = "/admin") => {
      const fetchImpl = fetchWithLogout(logoutStatus);
      render(
        <AppShell pathname={pathname} navigate={navigate} apiDeps={{ fetchImpl, navigate }}>
          <div>content</div>
        </AppShell>,
      );
      return fetchImpl;
    };

    it("sits in the Access group, ends the session server-side, then goes to the login screen", async () => {
      const navigate = vi.fn();
      const fetchImpl = renderShell(204, navigate);

      const access = screen.getByRole("group", { name: "Access" });
      await userEvent.setup().click(within(access).getByRole("button", { name: "Sign out" }));

      expect(fetchImpl).toHaveBeenCalledWith(
        "/api/accounts/logout",
        expect.objectContaining({ method: "POST", credentials: "include" }),
      );
      await waitFor(() => expect(navigate).toHaveBeenCalledWith("/admin/login"));
    });

    it("stays put and says so when the server could not end the session", async () => {
      const navigate = vi.fn();
      renderShell(503, navigate);

      await userEvent.setup().click(screen.getByRole("button", { name: "Sign out" }));

      expect(await screen.findByRole("alert")).toHaveTextContent("still signed in");
      expect(navigate).not.toHaveBeenCalled();
    });

    it("treats a 401 from logout as already signed out, not as a failure", async () => {
      const navigate = vi.fn();
      renderShell(401, navigate);

      await userEvent.setup().click(screen.getByRole("button", { name: "Sign out" }));

      await waitFor(() => expect(navigate).toHaveBeenCalledWith("/admin/login"));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it.each([
      [true, 1],
      [false, 0],
    ])("on pageshow with persisted=%s reloads %i time(s), so a back/forward-cache restore asks the server again", (persisted, reloads) => {
      const reload = vi.fn();
      vi.stubGlobal("location", { pathname: "/admin", reload });
      renderShell(204, vi.fn());

      fireEvent(window, Object.assign(new Event("pageshow"), { persisted }));

      expect(reload).toHaveBeenCalledTimes(reloads);
    });
  });

  describe("auth screens", () => {
    it("shows the login screen alone, with no menu, on wide and narrow viewports", () => {
      for (const narrow of [false, true]) {
        stubMatchMedia(narrow);
        const { unmount } = render(
          <AppShell pathname="/admin/login">
            <div>content</div>
          </AppShell>,
        );

        expect(screen.getByRole("main")).toHaveTextContent("content");
        expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
        expect(screen.queryByRole("link")).not.toBeInTheDocument();
        expect(screen.queryByRole("button")).not.toBeInTheDocument();
        unmount();
      }
    });
  });

  describe("join route", () => {
    it("shows the join screen alone, with no menu, and never calls GET /session (a 401 there would lose the token)", async () => {
      const fetchImpl = vi.fn();
      render(
        <AppShell pathname="/admin/join" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.getByRole("main")).toHaveTextContent("content");
      expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe("skip link", () => {
    it("is the first focusable element in the document", () => {
      const { container } = render(
        <AppShell pathname="/admin">
          <button type="button">First content control</button>
        </AppShell>,
      );

      const focusable = container.querySelectorAll("a[href], button, [tabindex]");
      expect(focusable[0]).toHaveTextContent("Skip to main content");
    });

    it("moves focus to the main content region on activation", async () => {
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin">
          <button type="button">First content control</button>
        </AppShell>,
      );

      await user.click(screen.getByRole("link", { name: "Skip to main content" }));

      expect(document.activeElement).toHaveAttribute("id", "main-content");
    });
  });

  describe("keyboard reachability", () => {
    it("tabs through the skip link then every nav item in DOM order before reaching page content", async () => {
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin">
          <button type="button">First content control</button>
        </AppShell>,
      );

      const expectedOrder = ["Skip to main content", ...NAV_LABELS, "Sign out", "First content control"];

      for (const name of expectedOrder) {
        await user.tab();
        expect(document.activeElement).toHaveAccessibleName(name);
      }
    });

    it("activating a nav item with Enter navigates to its route", async () => {
      const navigate = vi.fn();
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin" navigate={navigate}>
          <div>content</div>
        </AppShell>,
      );

      screen.getByRole("link", { name: "Conflicts" }).focus();
      await user.keyboard("{Enter}");

      expect(navigate).toHaveBeenCalledWith("/admin/conflicts");
    });
  });

  // Regression coverage for the fix (code review finding — connectors/health
  // WP7): a prior revision rendered nav items as `<div role="link">`, which
  // has no `href` at all — middle-click/ctrl+click to open in a new tab, and
  // right-click "copy link address," both silently failed. Every nav item
  // must now be a real `<a href>`, and a modified/non-primary click must
  // fall through to native browser handling instead of being hijacked by
  // the injectable `navigate` seam.
  describe("real link semantics", () => {
    it("every nav item is a real <a href> pointing at its route, not a div wearing role=\"link\"", () => {
      render(
        <AppShell pathname="/admin">
          <div>content</div>
        </AppShell>,
      );

      for (const [label, href] of [
        ["Home", "/admin"],
        ["Members", "/admin/members"],
        ["Conflicts", "/admin/conflicts"],
        ["Projects", "/admin/projects"],
        ["Connectors", "/admin/connectors"],
        ["Confluence Pages", "/admin/confluence-pages"],
        ["Confluence export", "/admin/wiki-export"],
        ["LLM Usage", "/admin/llm-usage"],
        ["Indexing features", "/admin/indexing"],
        ["LLM enrichment policy", "/admin/indexing-policy"],
      ] as const) {
        const link = screen.getByRole("link", { name: label });
        expect(link.tagName).toBe("A");
        expect(link).toHaveAttribute("href", href);
      }
    });

    it("a plain left-click is intercepted and routed through the injectable navigate seam", async () => {
      const navigate = vi.fn();
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin" navigate={navigate}>
          <div>content</div>
        </AppShell>,
      );

      await user.click(screen.getByRole("link", { name: "Conflicts" }));

      expect(navigate).toHaveBeenCalledWith("/admin/conflicts");
    });

    it("a Ctrl/Cmd/Shift/Alt-modified click, or a non-primary button, is left alone for the browser's own new-tab/new-window handling", () => {
      const navigate = vi.fn();
      render(
        <AppShell pathname="/admin" navigate={navigate}>
          <div>content</div>
        </AppShell>,
      );

      const link = screen.getByRole("link", { name: "Conflicts" });

      fireEvent.click(link, { ctrlKey: true });
      fireEvent.click(link, { metaKey: true });
      fireEvent.click(link, { shiftKey: true });
      fireEvent.click(link, { altKey: true });
      fireEvent.click(link, { button: 1 });

      expect(navigate).not.toHaveBeenCalled();
    });
  });

  describe("responsive collapse at the 768px breakpoint", () => {
    it("renders the desktop Sidebar and no menu trigger above the breakpoint", () => {
      stubMatchMedia(false);
      render(
        <AppShell pathname="/admin">
          <div>content</div>
        </AppShell>,
      );

      expect(screen.getByRole("navigation", { name: "Main" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Open navigation menu" })).not.toBeInTheDocument();
    });

    it("collapses into the Sheet drawer at and below the breakpoint", async () => {
      stubMatchMedia(true);
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin">
          <div>content</div>
        </AppShell>,
      );

      // No desktop Sidebar landmark at all until the drawer is opened.
      expect(screen.queryByRole("navigation", { name: "Main" })).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Open navigation menu" }));

      const drawer = screen.getByRole("dialog", { name: "Navigation" });
      expect(within(drawer).getByRole("navigation", { name: "Main" })).toBeInTheDocument();
      expect(within(drawer).getByRole("link", { name: "Connectors" })).toBeInTheDocument();
    });

    it("closes the drawer when the overlay is clicked", async () => {
      stubMatchMedia(true);
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin">
          <div>content</div>
        </AppShell>,
      );

      await user.click(screen.getByRole("button", { name: "Open navigation menu" }));
      const dialog = screen.getByRole("dialog", { name: "Navigation" });
      // `SheetOverlay` renders as the dialog's first child by construction
      // (AppShell.tsx renders it before `SheetPanel`) — no accessible
      // role/name of its own to query by, since it's a decorative
      // click-catcher, not a control.
      const overlay = dialog.firstElementChild as HTMLElement;

      fireEvent.click(overlay);

      expect(screen.queryByRole("dialog", { name: "Navigation" })).not.toBeInTheDocument();
    });

    // Bug fix: `SheetPanel` (sheet.tsx's `PANEL_BASE`) renders on `bg-raised`,
    // but the drawer's inactive nav items use `text-muted` — a pairing that
    // fails WCAG AA in light mode (3.81:1, below the 4.5:1 minimum;
    // AppShell.contrast.test.tsx only proves `text-muted` against
    // `bg-canvas`, the desktop Topbar's background, never against
    // `bg-raised`). AppShell.tsx now overrides the drawer panel's background
    // to the canvas token via inline style — this test is the DOM-level
    // regression guard the token-level contrast test can't provide on its
    // own, since that test never renders the component.
    it("renders the drawer panel against the canvas background token, not the raised token its bg-raised class would otherwise resolve to", async () => {
      stubMatchMedia(true);
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin">
          <div>content</div>
        </AppShell>,
      );

      await user.click(screen.getByRole("button", { name: "Open navigation menu" }));

      const dialog = screen.getByRole("dialog", { name: "Navigation" });
      const panel = dialog.lastElementChild as HTMLElement;
      expect(panel.style.backgroundColor).toBe("var(--ds-color-semantic-canvas)");
    });

    it("closes the drawer and navigates when a drawer nav item is activated", async () => {
      stubMatchMedia(true);
      const navigate = vi.fn();
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin" navigate={navigate}>
          <div>content</div>
        </AppShell>,
      );

      await user.click(screen.getByRole("button", { name: "Open navigation menu" }));
      await user.click(screen.getByRole("link", { name: "Members" }));

      expect(navigate).toHaveBeenCalledWith("/admin/members");
      expect(screen.queryByRole("dialog", { name: "Navigation" })).not.toBeInTheDocument();
    });
  });

  // Bug fix: the mobile drawer renders `role="dialog" aria-modal="true"` —
  // a promise to assistive tech that background content is inert while it's
  // open — but `@knowhow/ui`'s `Sheet`/`SheetPanel` provide no focus-trap,
  // Escape handling, or focus management of their own (verified against
  // sheet.tsx), and AppShell never wired in the shared `useModalFocusTrap`
  // hook every other Modal-in-this-package caller (MembersScreen,
  // ApiKeysScreen, OAuthClientsScreen, ConnectorsPanel, ConflictsPanel)
  // already uses for the identical gap. Tab could wander past the drawer
  // into the desktop nav/page content behind it, Escape did nothing, and
  // focus never moved into the drawer on open or back to the trigger button
  // on close.
  describe("mobile drawer focus-trap/return", () => {
    it("moves focus into the drawer (first focusable element) on open, traps Tab/Shift+Tab inside it, and returns focus to the trigger button on overlay click", async () => {
      stubMatchMedia(true);
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin">
          <div>content</div>
        </AppShell>,
      );

      const triggerButton = screen.getByRole("button", { name: "Open navigation menu" });
      triggerButton.focus();
      await user.click(triggerButton);

      const dialog = await screen.findByRole("dialog", { name: "Navigation" });
      const closeButton = within(dialog).getByRole("button", { name: "Close navigation menu" });

      // First focusable element inside the drawer gets focus on open.
      expect(closeButton).toHaveFocus();

      // Shift+Tab from the FIRST element wraps to the LAST — never escapes
      // the drawer into the (visually hidden) desktop nav/page behind it.
      await user.tab({ shift: true });
      expect(within(dialog).getByRole("button", { name: "Sign out" })).toHaveFocus();

      // Tab from the LAST element wraps back to the FIRST.
      await user.tab();
      expect(closeButton).toHaveFocus();

      const overlay = dialog.firstElementChild as HTMLElement;
      fireEvent.click(overlay);

      expect(screen.queryByRole("dialog", { name: "Navigation" })).not.toBeInTheDocument();
      expect(triggerButton).toHaveFocus();
    });

    it("Escape closes the drawer and returns focus to the trigger button", async () => {
      stubMatchMedia(true);
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin">
          <div>content</div>
        </AppShell>,
      );

      const triggerButton = screen.getByRole("button", { name: "Open navigation menu" });
      await user.click(triggerButton);
      await screen.findByRole("dialog", { name: "Navigation" });

      await user.keyboard("{Escape}");

      expect(screen.queryByRole("dialog", { name: "Navigation" })).not.toBeInTheDocument();
      expect(triggerButton).toHaveFocus();
    });
  });

  describe("mobile / accessibility combined pass (narrow viewport)", () => {
    it("keeps the skip link reachable and functional at a narrow viewport", async () => {
      stubMatchMedia(true);
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin">
          <button type="button">First content control</button>
        </AppShell>,
      );

      await user.tab();
      expect(document.activeElement).toHaveAccessibleName("Skip to main content");
      await user.keyboard("{Enter}");
      expect(document.activeElement).toHaveAttribute("id", "main-content");
    });

    it("keeps every nav link keyboard-reachable, in order, inside the open drawer", async () => {
      stubMatchMedia(true);
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin">
          <div>content</div>
        </AppShell>,
      );

      await user.click(screen.getByRole("button", { name: "Open navigation menu" }));
      const drawer = screen.getByRole("dialog", { name: "Navigation" });
      const links = within(drawer).getAllByRole("link");

      expect(links.map((link) => link.textContent)).toEqual([...NAV_LABELS]);
      for (const link of links) {
        expect(link).toHaveAttribute("tabindex", "0");
      }
    });

    it("renders the menu trigger, every drawer nav link, and the close control at or above 44x44px", async () => {
      stubMatchMedia(true);
      const user = userEvent.setup();
      render(
        <AppShell pathname="/admin">
          <div>content</div>
        </AppShell>,
      );

      const menuButton = screen.getByRole("button", { name: "Open navigation menu" });
      expect(getComputedStyle(menuButton).minWidth).toBe("44px");
      expect(getComputedStyle(menuButton).minHeight).toBe("44px");

      await user.click(menuButton);
      const drawer = screen.getByRole("dialog", { name: "Navigation" });

      for (const link of within(drawer).getAllByRole("link")) {
        expect(getComputedStyle(link).minWidth).toBe("44px");
        expect(getComputedStyle(link).minHeight).toBe("44px");
      }

      const closeButton = within(drawer).getByRole("button", { name: "Close navigation menu" });
      expect(getComputedStyle(closeButton).minWidth).toBe("44px");
      expect(getComputedStyle(closeButton).minHeight).toBe("44px");
    });
  });

  // docs/plans/plan-oidc-machine-credentials.md Phase 4: the concrete
  // mechanism behind "OAuth clients" being admin-only — the nav entry itself
  // is hidden from a `member`-role session, so they never reach the screen.
  // Server-side CASL enforcement of the routes this nav entry links to is
  // Phase 3's own coverage, not re-tested here.
  //
  // Bug fix (found by codebase-wide bug sweep): `ApiKeysScreen` is governed
  // by the exact same admin-only CASL shape as `OAuthClientsScreen`
  // (`accounts/domain/authorization.ts` only grants `manage ApiKey` inside
  // its `role === "admin"` block, with no unconditional `read ApiKey` grant
  // for members) — but the "API keys" nav entry had no `role: "admin"`
  // restriction, so a member saw a normal-looking nav link that always 403'd
  // once clicked, with no client-side gate to hide it. Now mirrors "OAuth
  // clients" exactly.
  describe("admin-only nav gating", () => {
    it("hides the Projects nav item when the server reports projects are off", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ userId: "u1", tenantId: "t1", role: "admin", projectsEnabled: false }), { status: 200 }),
      );
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      await waitFor(() => expect(screen.queryByRole("link", { name: "Projects" })).not.toBeInTheDocument());
    });

    it.each([
      ["admin", true, true],
      ["admin", false, false],
      ["admin", undefined, false],
      ["member", true, false],
    ] as const)("Convention rules nav item: role %s, server flag %s -> shown %s", async (role, flag, shown) => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ userId: "u1", tenantId: "t1", role, conventionRulesEnabled: flag }), { status: 200 }));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );
      if (shown) expect(await screen.findByRole("link", { name: "Convention rules" })).toHaveAttribute("href", "/admin/convention-rules");
      else {
        await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
        await new Promise((r) => setTimeout(r, 0));
        expect(screen.queryByRole("link", { name: "Convention rules" })).not.toBeInTheDocument();
      }
    });

    it.each([
      [true, true],
      [false, false],
      [undefined, false],
    ] as const)("Agent keys nav item: server flag %s -> shown %s (any role)", async (flag, shown) => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ userId: "u1", tenantId: "t1", role: "member", agentNotesEnabled: flag }), { status: 200 }));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );
      if (shown) expect(await screen.findByRole("link", { name: "Agent keys" })).toHaveAttribute("href", "/admin/agent-keys");
      else {
        await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
        await new Promise((r) => setTimeout(r, 0));
        expect(screen.queryByRole("link", { name: "Agent keys" })).not.toBeInTheDocument();
      }
    });

    it.each([
      [true, true],
      [false, false],
      [undefined, false],
    ] as const)("Memory costing nav item: server flag %s -> shown %s (any role)", async (flag, shown) => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ userId: "u1", tenantId: "t1", role: "member", observationsEnabled: flag }), { status: 200 }));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );
      if (shown) expect(await screen.findByRole("link", { name: "Memory costing" })).toHaveAttribute("href", "/admin/memory-costing");
      else {
        await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
        await new Promise((r) => setTimeout(r, 0));
        expect(screen.queryByRole("link", { name: "Memory costing" })).not.toBeInTheDocument();
      }
    });

    it.each([
      [true, true],
      [false, false],
      [undefined, false],
    ] as const)("Groups nav item: server flag %s -> shown %s (any role)", async (flag, shown) => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ userId: "u1", tenantId: "t1", role: "member", groupsEnabled: flag }), { status: 200 }));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );
      if (shown) expect(await screen.findByRole("link", { name: "Groups" })).toHaveAttribute("href", "/admin/groups");
      else {
        await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
        await new Promise((r) => setTimeout(r, 0));
        expect(screen.queryByRole("link", { name: "Groups" })).not.toBeInTheDocument();
      }
    });

    it("never renders the API keys nav item for a member-role session", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(sessionResponse("member"));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
      expect(screen.queryByRole("link", { name: "API keys" })).not.toBeInTheDocument();
    });

    it("renders the API keys nav item for an admin-role session", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(sessionResponse("admin"));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      expect(await screen.findByRole("link", { name: "API keys" })).toHaveAttribute("href", "/admin/api-keys");
    });

    it("never renders the API keys nav item before the session lookup resolves, or if it fails", async () => {
      const fetchImpl = vi.fn().mockRejectedValue(new TypeError("network down"));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
      expect(screen.queryByRole("link", { name: "API keys" })).not.toBeInTheDocument();
    });

    it("never renders the OAuth clients nav item for a member-role session", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(sessionResponse("member"));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
      expect(screen.queryByRole("link", { name: "OAuth clients" })).not.toBeInTheDocument();
    });

    it("renders the OAuth clients nav item for an admin-role session", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(sessionResponse("admin"));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      expect(await screen.findByRole("link", { name: "OAuth clients" })).toHaveAttribute("href", "/admin/oauth-clients");
    });

    it("never renders the OAuth clients nav item before the session lookup resolves, or if it fails", async () => {
      const fetchImpl = vi.fn().mockRejectedValue(new TypeError("network down"));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
      expect(screen.queryByRole("link", { name: "OAuth clients" })).not.toBeInTheDocument();
    });

    // Code-review finding: this GET /session call is guaranteed to 401 on
    // the login route (nobody is authenticated yet) — skipping it there
    // avoids a wasted request on every unauthenticated page load. The
    // admin-only nav item stays correctly hidden regardless, since
    // `viewerRole` never leaves its initial `null` state.
    it("never calls GET /session on the login route", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(sessionResponse("admin"));
      render(
        <AppShell pathname="/admin/login" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  // docs/plans/plan-llm-usage-dashboard.md WP6: unlike "OAuth clients", the
  // "LLM Usage" nav entry carries no `role` field at all — it must render
  // for every session role (and even before/if the session lookup never
  // resolves), never gated the way the admin-only block above is.
  describe("LLM Usage nav item", () => {
    it("renders for a member-role session", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(sessionResponse("member"));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      expect(screen.getByRole("link", { name: "LLM Usage" })).toHaveAttribute("href", "/admin/llm-usage");
      await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
      expect(screen.getByRole("link", { name: "LLM Usage" })).toHaveAttribute("href", "/admin/llm-usage");
    });

    it("renders for an admin-role session", async () => {
      const fetchImpl = vi.fn().mockResolvedValueOnce(sessionResponse("admin"));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      expect(await screen.findByRole("link", { name: "LLM Usage" })).toHaveAttribute("href", "/admin/llm-usage");
    });

    it("renders even before the session lookup resolves, unlike the admin-only OAuth clients entry", () => {
      const fetchImpl = vi.fn().mockReturnValue(new Promise<Response>(() => {}));
      render(
        <AppShell pathname="/admin" apiDeps={{ fetchImpl }}>
          <div>content</div>
        </AppShell>,
      );

      expect(screen.getByRole("link", { name: "LLM Usage" })).toHaveAttribute("href", "/admin/llm-usage");
    });

    it("marks the nav item aria-current='page' when it is the active route", () => {
      render(
        <AppShell pathname="/admin/llm-usage">
          <div>content</div>
        </AppShell>,
      );

      expect(screen.getByRole("link", { name: "LLM Usage" })).toHaveAttribute("aria-current", "page");
      for (const label of NAV_LABELS.filter((label) => label !== "LLM Usage")) {
        expect(screen.getByRole("link", { name: label })).not.toHaveAttribute("aria-current");
      }
    });
  });
});
