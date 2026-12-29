// The persistent admin nav/dashboard shell (docs/specs/spec-connector-
// health.md Decision 4, plan-deliver-connector-health.md WP1). Every route
// in `App.tsx` renders inside this component from here on.
//
// Composed entirely from `@knowhow/ui` primitives that already exist,
// unmodified (verified against `packages/ui/src/components/{topbar,navbar,
// sheet}/*.tsx`): `Sidebar`/`SidebarItem` for the desktop nav, `Topbar` +
// `Sheet`/`SheetOverlay`/`SheetPanel` for the below-768px collapse. None of
// those primitives implement any accessibility/interactivity beyond a
// className string — `SidebarItem` is a plain, non-interactive `<div>`
// (`ComponentPropsWithoutRef<"div">`), a purely visual styling shell with no
// concept of `href`. Each nav item is therefore a REAL `<a href>` (native
// link semantics — keyboard-activatable, middle-click/ctrl+click opens a new
// tab, right-click offers "copy link address", none of which a `div`, even
// one wearing `role="link"`, ever provides) wrapping a `SidebarItem` purely
// for its visual styling; the anchor's own `onClick` intercepts a plain
// unmodified left-click to route through the injectable `navigate` seam
// below (`goTo`), but explicitly steps aside for a modified click (Ctrl/Cmd/
// Shift/Alt) or a non-primary button, so the browser's own new-tab/new-
// window handling is never hijacked.
//
// What's new composition here (none of it exists in `@knowhow/ui`):
//  - `aria-current="page"` on the active nav `<a>`, driven from the current
//    pathname — `SidebarItem`'s own `active` prop only drives its
//    `data-active` styling hook, never an ARIA attribute.
//  - a skip-to-main-content link as the very first focusable element,
//    landing focus on the `<main>` region via an explicit ref rather than
//    relying on native `href="#id"` fragment-focus behavior (jsdom has no
//    navigation model to exercise that path deterministically in tests —
//    real browsers get the identical outcome either way since the target
//    carries `tabIndex={-1}`).
//  - the `Sheet` open/close state, gated on a live `(max-width: 768px)`
//    media-query listener — the concrete breakpoint value UX & Design →
//    Responsive states (no such token exists in the KnowHow design system
//    today, verified against `_synthesisui/ds/knowhow/v3/GUIDE.md`).
//  - the mobile drawer's focus-trap/Escape/focus-return behavior (bug fix
//    — see `NavigationDrawer`'s own header comment below): `Sheet`/
//    `SheetPanel` provide none of it, so this `role="dialog" aria-modal`
//    drawer used to leave Tab free to wander into the page behind it and
//    Escape doing nothing, despite promising assistive tech otherwise.
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";

import { IconButton, Kicker, Sheet, SheetOverlay, SheetPanel, Sidebar, SidebarItem, Text, Topbar } from "@knowhow/ui";

import type { RoleDto } from "@knowhow/accounts/http-contract";

import { ApiHttpError, getSession, JOIN_ROUTE, logout, LOGIN_ROUTE, type ApiClientDeps } from "../api/client";
import { useModalFocusTrap } from "../lib/use-modal-focus-trap.js";

/** UX & Design → Responsive's literal value: "at and below the 768px
 * breakpoint" — inclusive of 768px itself, not the more common
 * `max-width: 767px` desktop-exclusive convention. */
const NARROW_VIEWPORT_QUERY = "(max-width: 768px)";

/** The nav, grouped, in reading/DOM order — both the desktop `Sidebar` and
 * the mobile `Sheet` render it in this same order. A group without a
 * `heading` renders its items bare. An entry with a `role` is rendered only
 * for a signed-in user whose own session role matches it (admin-only "API
 * keys" and "OAuth clients"): a member never reaches the screen at all.
 * Server-side CASL enforcement of the routes remains the actual
 * authorization boundary — this is a convenience, not the enforcement point. */
const NAV_GROUPS: ReadonlyArray<{
  heading?: string;
  items: ReadonlyArray<{ label: string; href: string; role?: RoleDto; feature?: "projects" | "conventionRules" | "agentNotes" | "observations" | "groups" }>;
}> = [
  { items: [{ label: "Home", href: "/admin" }] },
  {
    heading: "Content",
    items: [
      { label: "Projects", href: "/admin/projects", feature: "projects" },
      { label: "Convention rules", href: "/admin/convention-rules", role: "admin", feature: "conventionRules" },
      { label: "Connectors", href: "/admin/connectors" },
      { label: "Confluence Pages", href: "/admin/confluence-pages" },
      { label: "Conflicts", href: "/admin/conflicts" },
      { label: "Confluence export", href: "/admin/wiki-export" },
    ],
  },
  {
    heading: "Indexing",
    items: [
      { label: "Indexing features", href: "/admin/indexing" },
      { label: "LLM enrichment policy", href: "/admin/indexing-policy" },
      { label: "LLM Usage", href: "/admin/llm-usage" },
      { label: "Memory costing", href: "/admin/memory-costing", feature: "observations" },
    ],
  },
  {
    heading: "Access",
    items: [
      { label: "Members", href: "/admin/members" },
      { label: "API keys", href: "/admin/api-keys", role: "admin" },
      { label: "Agent keys", href: "/admin/agent-keys", feature: "agentNotes" },
      { label: "Groups", href: "/admin/groups", feature: "groups" },
      { label: "OAuth clients", href: "/admin/oauth-clients", role: "admin" },
    ],
  },
];

/** WCAG 2.5.5 / iOS HIG's 44x44px minimum tappable-control size (UX &
 * Design → Responsive), applied to the controls that only need to clear it
 * at and below the breakpoint. Plain inline styles rather than a Tailwind
 * arbitrary-value class: jsdom never runs the real Tailwind build this
 * package's tests execute under (no CSS pipeline in `vitest.config.ts`),
 * so a class name alone can't be asserted on deterministically — an inline
 * `min-width`/`min-height` is readable via `getComputedStyle` regardless,
 * and (per `sheet.tsx`'s own header comment about never stacking two
 * utilities for the same CSS property) `min-width`/`min-height` are a
 * different property to the primitives' own fixed `width`/`height`, so
 * there is no cascade/specificity race to lose either. */
const TOUCH_TARGET_STYLE = { minWidth: 44, minHeight: 44 } as const;

/** `SheetPanel` renders on `bg-raised` (`sheet.tsx`'s `PANEL_BASE`), but this
 * drawer's inactive nav text/icons use `text-muted` — a pairing never proven
 * accessible by `AppShell.contrast.test.tsx` (which only checks `text-muted`
 * against `bg-canvas`, the desktop Topbar's background) and which actually
 * fails WCAG AA in light mode: `--ds-color-semantic-muted` (#71717a) against
 * `--ds-color-semantic-raised` (#e4e4e7) is 3.81:1, below the 4.5:1 minimum
 * for normal text (dark mode passes at 5.81:1). Overriding just this panel's
 * background to the canvas token reuses the pairing `AppShell.contrast.test.tsx`
 * already proves compliant (4.63:1) instead of introducing a third pairing to
 * prove. Inline style, not a second `bg-*` utility class stacked onto
 * `SheetPanel`'s own `bg-raised` (per `sheet.tsx`'s own "never stack two
 * utilities for the same CSS property" rule, echoed by `TOUCH_TARGET_STYLE`
 * above) — same-specificity classes would make the winner depend on
 * stylesheet emission order, not source order. */
const CANVAS_STYLE = { backgroundColor: "var(--ds-color-semantic-canvas)" } as const;

/** Items are full-strength text so the muted group headings read a shade
 * lighter than them. Inline so it beats `SidebarItem`'s own colour classes. */
const ITEM_STYLE = { color: "var(--ds-color-semantic-foreground)" } as const;

/** `SidebarItem`'s own active classes (primary on overlay) are a pairing
 * AppShell.contrast.test.tsx does not prove; foreground on surface it does. */
const ACTIVE_ITEM_STYLE = { ...ITEM_STYLE, backgroundColor: "var(--ds-color-semantic-surface)" } as const;

/** Tracks `NARROW_VIEWPORT_QUERY` with a live listener (not a one-time
 * read) so a real resize/rotate updates the shell without a reload.
 * Degrades to `false` (desktop layout) when `matchMedia` isn't available
 * at all — jsdom (this repo's `jsdom@30`) implements no `window.matchMedia`
 * by default (verified against the installed package), so this is also
 * this hook's behavior in every test that doesn't stub it. */
function useIsNarrowViewport(): boolean {
  const getMatches = (): boolean =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(NARROW_VIEWPORT_QUERY).matches
      : false;

  const [isNarrow, setIsNarrow] = useState<boolean>(getMatches);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mediaQueryList = window.matchMedia(NARROW_VIEWPORT_QUERY);
    setIsNarrow(mediaQueryList.matches);

    function handleChange(event: MediaQueryListEvent): void {
      setIsNarrow(event.matches);
    }

    if (typeof mediaQueryList.addEventListener === "function") {
      mediaQueryList.addEventListener("change", handleChange);
      return () => mediaQueryList.removeEventListener("change", handleChange);
    }
    // Safari <14 fallback — deprecated, but still the only listener API
    // there.
    const legacy = mediaQueryList as unknown as {
      addListener: (callback: (event: MediaQueryListEvent) => void) => void;
      removeListener: (callback: (event: MediaQueryListEvent) => void) => void;
    };
    legacy.addListener(handleChange);
    return () => legacy.removeListener(handleChange);
  }, []);

  return isNarrow;
}

export interface AppShellProps {
  /** The current route, used to compute which nav item is active — mirrors
   * `App.tsx`'s own injectable `pathname` prop (defaults to the real
   * browser location) so this component is testable the same way. */
  pathname?: string;
  /** Injectable for tests — defaults to a real browser navigation, the
   * same seam `LoginScreen`'s own `navigate` prop already uses. There is
   * no client-side router anywhere in `packages/admin` (`App.tsx`'s own
   * header comment): every nav link is a full navigation, not a
   * client-side route change. */
  navigate?: (path: string) => void;
  /** Injectable fetch seam for the nav's own `GET /session` role lookup —
   * defaults to the real `fetch` (see `api/client.ts`), same seam every
   * screen's `apiDeps` prop already uses. */
  apiDeps?: ApiClientDeps;
  children: ReactNode;
}

function defaultNavigate(path: string): void {
  window.location.href = path;
}

export function AppShell({ pathname = window.location.pathname, navigate = defaultNavigate, apiDeps = {}, children }: AppShellProps) {
  const isNarrow = useIsNarrowViewport();
  const [sheetOpen, setSheetOpen] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  // `null` until the session lookup resolves (or fails) — an admin-only nav
  // entry stays hidden until a role is actually known, never shown
  // optimistically. A failed lookup (e.g. not yet signed in, on the login
  // route) leaves this `null` forever, which is the same "hidden" outcome —
  // this is a convenience gate, not the enforcement point (see NAV_GROUPS's
  // own header comment), so there is nothing further to surface on failure.
  const [viewerRole, setViewerRole] = useState<RoleDto | null>(null);
  // Shown until the server says the feature is off (an older server omits the field).
  const [projectsEnabled, setProjectsEnabled] = useState(true);
  // Unlike projects, shown only once the server says it is on (the flag defaults off; an older server omits the field).
  const [conventionRulesEnabled, setConventionRulesEnabled] = useState(false);
  // Same shown-only-when-on rule: AGENT_NOTES_ENABLED defaults off.
  const [agentNotesEnabled, setAgentNotesEnabled] = useState(false);
  // Same shown-only-when-on rule: the memory-costing routes exist only when observations are wired.
  const [observationsEnabled, setObservationsEnabled] = useState(false);
  // Same shown-only-when-wired rule: the server reports whether the group routes exist.
  const [groupsEnabled, setGroupsEnabled] = useState(false);

  const loadSessionRole = useCallback(async () => {
    try {
      const session = await getSession(apiDeps);
      setViewerRole(session.role);
      setProjectsEnabled(session.projectsEnabled !== false);
      setConventionRulesEnabled(session.conventionRulesEnabled === true);
      setAgentNotesEnabled(session.agentNotesEnabled === true);
      setObservationsEnabled(session.observationsEnabled === true);
      setGroupsEnabled(session.groupsEnabled === true);
    } catch {
      setViewerRole(null);
    }
    // apiDeps is a test-only seam that is stable for the component's
    // lifetime in real usage (see every screen's identical justification).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // Skip on the login route (code-review finding): nobody is
    // authenticated there yet, so this call is guaranteed to 401 — pure
    // waste, and it would otherwise fire on every single page load before
    // a user has even signed in. The admin-only nav item stays correctly
    // hidden either way (`viewerRole` starts `null`).
    if (pathname === LOGIN_ROUTE || pathname === JOIN_ROUTE) {
      return;
    }
    loadSessionRole();
  }, [loadSessionRole, pathname]);

  const [signOutFailed, setSignOutFailed] = useState(false);

  async function signOut(): Promise<void> {
    setSignOutFailed(false);
    try {
      await logout(apiDeps);
    } catch (error) {
      // A 401 means there is no session left to end (the client already
      // redirects); anything else may have left it live, so say so.
      if (!(error instanceof ApiHttpError && error.status === 401)) {
        setSignOutFailed(true);
      }
      return;
    }
    goTo(LOGIN_ROUTE);
  }

  // Back after signing out can restore a page from the browser's
  // back/forward cache, data and all; reloading makes it ask the server again.
  useEffect(() => {
    function handlePageShow(event: PageTransitionEvent): void {
      if (event.persisted) {
        window.location.reload();
      }
    }
    window.addEventListener("pageshow", handlePageShow);
    return () => window.removeEventListener("pageshow", handlePageShow);
  }, []);

  // A resize back to desktop width while the mobile drawer happens to be
  // open must not leave it stuck open underneath the now-visible desktop
  // nav.
  useEffect(() => {
    if (!isNarrow) {
      setSheetOpen(false);
    }
  }, [isNarrow]);

  function handleSkipToContent(event: MouseEvent<HTMLAnchorElement>): void {
    event.preventDefault();
    mainRef.current?.focus();
  }

  function goTo(href: string): void {
    setSheetOpen(false);
    navigate(href);
  }

  // A modified click (Ctrl/Cmd/Shift/Alt) or a non-primary mouse button is
  // the user's own explicit request for native browser handling — open in a
  // new tab, new window, etc. — and must never be hijacked by the injectable
  // `navigate` seam. Only a plain, unmodified primary click is intercepted.
  function handleNavItemClick(event: MouseEvent<HTMLAnchorElement>, href: string): void {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    goTo(href);
  }

  function renderNavItems(touchTarget: boolean) {
    return NAV_GROUPS.map(({ heading, items }) => {
      const links = items
        .filter((item) => item.role === undefined || item.role === viewerRole)
        .filter((item) => item.feature !== "projects" || projectsEnabled)
        .filter((item) => item.feature !== "conventionRules" || conventionRulesEnabled)
        .filter((item) => item.feature !== "agentNotes" || agentNotesEnabled)
        .filter((item) => item.feature !== "observations" || observationsEnabled)
        .filter((item) => item.feature !== "groups" || groupsEnabled)
        .map((item) => {
          const active = pathname === item.href;
          return (
            <a
              key={item.href}
              href={item.href}
              className="flex items-center rounded-md"
              tabIndex={0}
              aria-current={active ? "page" : undefined}
              style={touchTarget ? TOUCH_TARGET_STYLE : undefined}
              onClick={(event) => handleNavItemClick(event, item.href)}
            >
              <SidebarItem active={active} className="w-full" style={active ? ACTIVE_ITEM_STYLE : ITEM_STYLE}>
                {item.label}
              </SidebarItem>
            </a>
          );
        });
      if (heading === undefined) {
        return links;
      }
      const headingId = `nav-group-${heading.toLowerCase()}`;
      return (
        <div key={heading} role="group" aria-labelledby={headingId} className="flex flex-col gap-3xs">
          <Kicker id={headingId} className="px-sm pt-sm">
            {heading}
          </Kicker>
          {links}
          {heading === "Access" ? renderSignOut(touchTarget) : null}
        </div>
      );
    });
  }

  function renderSignOut(touchTarget: boolean) {
    return (
      <>
        <button
          type="button"
          className="flex items-center rounded-md text-left cursor-pointer"
          style={touchTarget ? TOUCH_TARGET_STYLE : undefined}
          onClick={() => void signOut()}
        >
          <SidebarItem className="w-full" style={ITEM_STYLE}>
            Sign out
          </SidebarItem>
        </button>
        {signOutFailed ? (
          <Text role="alert" size="sm" className="px-sm">
            Sign out failed. You are still signed in; try again.
          </Text>
        ) : null}
      </>
    );
  }

  const brand = (
    <Text as="strong" size="lg" className="font-display text-foreground">
      KnowHow
    </Text>
  );

  // Signed-out screens get no menu: there is nowhere for it to lead yet.
  if (pathname === LOGIN_ROUTE || pathname === JOIN_ROUTE) {
    return <main className="min-h-screen bg-canvas">{children}</main>;
  }

  return (
    <div className={isNarrow ? "min-h-screen flex flex-col" : "min-h-screen flex"}>
      {/* Very first focusable element in the document (Accessibility —
          "a skip to main content link precedes the nav"). */}
      <a
        href="#main-content"
        onClick={handleSkipToContent}
        className="sr-only focus:not-sr-only focus:[position:fixed] focus:top-2xs focus:left-2xs focus:z-50 focus:bg-surface focus:text-foreground focus:rounded-md focus:px-sm focus:py-2xs focus:[border:2px_solid_var(--ds-color-semantic-primary)]"
      >
        Skip to main content
      </a>

      {isNarrow ? (
        <Topbar>
          {brand}
          <IconButton
            style={TOUCH_TARGET_STYLE}
            aria-label="Open navigation menu"
            aria-haspopup="dialog"
            aria-expanded={sheetOpen}
            onClick={() => setSheetOpen(true)}
          >
            <MenuGlyph />
          </IconButton>
        </Topbar>
      ) : (
        // Sticky and self-scrolling so the menu stays put beside long screens.
        <Sidebar
          role="navigation"
          aria-label="Main"
          className="w-56 shrink-0 h-screen sticky top-0 overflow-y-auto"
          style={CANVAS_STYLE}
        >
          <div className="px-sm pb-sm">{brand}</div>
          {renderNavItems(false)}
        </Sidebar>
      )}

      {isNarrow && sheetOpen ? (
        <NavigationDrawer onClose={() => setSheetOpen(false)}>{renderNavItems(true)}</NavigationDrawer>
      ) : null}

      {/* `tabIndex={-1}` makes this a valid, non-tab-order focus target
          for the skip link above without it becoming part of the normal
          tab sequence itself. `bg-canvas` matches GUIDE.md's documented
          `<main className="bg-canvas ...">` convention — without it, the
          main content area paints as the browser's unstyled document
          background (white) in both light and dark scheme, which starves
          contrast for any `text-foreground`-on-transparent element inside
          it (confirmed: dark-mode `text-foreground` against that
          undocumented white fallback measured 1.10:1, WCAG AA needs
          4.5:1 — see ConnectorsPanel.contrast.test.tsx). */}
      <main id="main-content" ref={mainRef} tabIndex={-1} className="flex-1 min-w-0 bg-canvas">
        {children}
      </main>
    </div>
  );
}

interface NavigationDrawerProps {
  onClose: () => void;
  children: ReactNode;
}

/** The mobile nav `Sheet`, split out purely so `useModalFocusTrap` (bug fix
 * — see this hook's own header comment) only mounts/unmounts alongside the
 * drawer itself, exactly matching every other `Modal` caller's pattern in
 * this package (`ConnectorsPanel.tsx`'s `ClearQuarantineConfirmModal`, etc.):
 * this drawer renders `role="dialog" aria-modal="true"` (same as those
 * Modals), which promises assistive tech that background content is
 * inaccessible while it's open — but until this fix, nothing actually
 * enforced that: Tab/Shift+Tab could wander past the drawer into the
 * (visually hidden, but still in the DOM and still focusable) desktop nav
 * and page content behind it, Escape did nothing, and focus was never moved
 * into the drawer on open or back to the trigger button on close. `@knowhow/ui`'s
 * `Sheet`/`SheetPanel` are plain styled `<div>`s with none of this behavior
 * of their own (verified against `sheet.tsx`), same gap `use-modal-focus-
 * trap.ts`'s header comment already documents for `Modal`. */
function NavigationDrawer({ onClose, children }: NavigationDrawerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef, onClose);

  return (
    <Sheet role="dialog" aria-modal="true" aria-label="Navigation">
      <SheetOverlay onClick={onClose} />
      <SheetPanel style={CANVAS_STYLE}>
        <div ref={panelRef}>
          <div className="flex items-center justify-between mb-md">
            <Text as="strong">Menu</Text>
            <IconButton style={TOUCH_TARGET_STYLE} aria-label="Close navigation menu" onClick={onClose}>
              <CloseGlyph />
            </IconButton>
          </div>
          <div role="navigation" aria-label="Main" className="flex flex-col gap-3xs">
            {children}
          </div>
        </div>
      </SheetPanel>
    </Sheet>
  );
}

function MenuGlyph() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2">
      <line x1="3" y1="6" x2="21" y2="6" />
      <line x1="3" y1="12" x2="21" y2="12" />
      <line x1="3" y1="18" x2="21" y2="18" />
    </svg>
  );
}

function CloseGlyph() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2">
      <line x1="4" y1="4" x2="20" y2="20" />
      <line x1="20" y1="4" x2="4" y2="20" />
    </svg>
  );
}
