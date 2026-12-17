// WCAG AA color-contrast proof for the new nav shell's text/icons (PRD
// docs/specs/spec-connector-health.md UX & Design → Accessibility: "no
// such requirement is documented anywhere in the KnowHow design system's
// GUIDE.md today, so this feature states it explicitly rather than
// assuming the existing semantic color tokens already clear that bar").
//
// Test-layer choice (plan-deliver-connector-health.md WP1's own "state
// your choice and why"): a `packages/admin` unit test, not a browser-
// rendered/`jest-axe`-style check. Reasons:
//   1. No E2E harness exists yet for `packages/admin` (`plan-deliver-
//      connector-health.md`'s own WP1 note) — an E2E check is not
//      available at this unit at all.
//   2. `packages/admin`'s jsdom test environment never runs the real
//      Tailwind build (`vitest.config.ts` has no CSS pipeline configured,
//      verified) — there is no rendered computed style for a real
//      `getComputedStyle`-against-DOM check to inspect, and no
//      `jest-axe`/`axe-core` dependency exists anywhere in this repo today
//      (verified: no package.json references it) — adding one is a new
//      dependency this single feature would carry alone.
//   3. What the nav's text/icons actually render *as* is entirely
//      determined by which design-token hex values `NavbarItem`/`Topbar`/
//      `IconButton`'s Tailwind utility classes (`text-muted`, `bg-canvas`,
//      `bg-surface`, `text-foreground`) resolve to
//      (`_synthesisui/ds/knowhow/v3/tokens.css`) — reading that file
//      directly and computing the real WCAG contrast ratio for the exact
//      pairs the nav renders is a genuine regression guard (it reads the
//      real, current token values, not a hand-copied snapshot of them)
//      at the cheapest layer that can actually prove the requirement,
//      per `docs/rules/rule-testing.md` rule 9 ("cheapest layer that can
//      exercise them").
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

// Resolved from `process.cwd()` (this package's own `vitest.config.ts`
// root, confirmed to be `packages/admin` under `vitest run` — NOT via
// `new URL(relative, import.meta.url)`: Vite specially intercepts that
// exact pattern at build time for static-asset bundling, rewriting it to
// an `http://localhost:.../@fs/...` dev-server URL instead of leaving it
// as a plain runtime filesystem path — verified empirically, it is not
// usable for a plain `fs.readFileSync` here).
//
// Resolves the same way `packages/admin/src/styles.css` does: import the
// *stable* (unversioned) re-export path, follow its own `@import` to
// whichever versioned file is actually active — so a future
// `synthesisui add knowhow` version bump doesn't require touching this
// test either, matching styles.css's own stated rationale for using the
// stable path over `v3/` directly.
const STABLE_TOKENS_PATH = path.resolve(process.cwd(), "../../_synthesisui/ds/knowhow/tokens.css");
const STABLE_TOKENS_CSS = readFileSync(STABLE_TOKENS_PATH, "utf8");

const importMatch = /@import\s+"([^"]+)";/.exec(STABLE_TOKENS_CSS);
if (!importMatch) {
  throw new Error(`AppShell.contrast.test.tsx: no @import found in ${STABLE_TOKENS_PATH}`);
}
const RESOLVED_TOKENS_PATH = path.resolve(path.dirname(STABLE_TOKENS_PATH), importMatch[1]);
const TOKENS_CSS = readFileSync(RESOLVED_TOKENS_PATH, "utf8");

/** Extracts `--name: value;` declarations from one flat `{ ... }` rule
 * block — sufficient for tokens.css's custom-property-only blocks (no
 * nested rules inside either block this file reads). */
function parseDeclarations(block: string): Map<string, string> {
  const declarations = new Map<string, string>();
  const pattern = /--([\w-]+):\s*([^;]+);/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(block)) !== null) {
    declarations.set(match[1], match[2].trim());
  }
  return declarations;
}

function extractBlock(css: string, selectorPrefix: string): string {
  const start = css.indexOf(selectorPrefix);
  if (start === -1) {
    throw new Error(`AppShell.contrast.test.tsx: selector not found in tokens.css: ${selectorPrefix}`);
  }
  const braceStart = css.indexOf("{", start);
  const braceEnd = css.indexOf("}", braceStart);
  return css.slice(braceStart + 1, braceEnd);
}

const ROOT_TOKENS = parseDeclarations(extractBlock(TOKENS_CSS, '[data-ds="knowhow"] {'));
const LIGHT_TOKENS = parseDeclarations(extractBlock(TOKENS_CSS, '[data-scheme="light"] [data-ds="knowhow"] {'));

/** Resolves a token name (no leading `--`) down to a literal `#rrggbb`,
 * following `var(--other-name)` indirection. `mode` is checked first,
 * falling back to `ROOT_TOKENS` for anything `mode` doesn't itself
 * redefine — exactly how the CSS cascade resolves `[data-scheme="light"]`'s
 * *partial* overrides in a real browser (it only redefines the semantic
 * aliases, never the base palette). */
function resolveHex(name: string, mode: Map<string, string>): string {
  const raw = mode.get(name) ?? ROOT_TOKENS.get(name);
  if (raw === undefined) {
    throw new Error(`AppShell.contrast.test.tsx: token not found: --${name}`);
  }
  if (raw.startsWith("#")) {
    if (raw.length !== 7) {
      throw new Error(`AppShell.contrast.test.tsx: expected a 6-digit hex for --${name}, got ${raw}`);
    }
    return raw;
  }
  const varMatch = /^var\(--([\w-]+)\)$/.exec(raw);
  if (!varMatch) {
    throw new Error(`AppShell.contrast.test.tsx: unresolvable token value for --${name}: ${raw}`);
  }
  return resolveHex(varMatch[1], mode);
}

function hexToRgb(hex: string): [number, number, number] {
  const normalized = hex.replace("#", "");
  return [
    parseInt(normalized.slice(0, 2), 16),
    parseInt(normalized.slice(2, 4), 16),
    parseInt(normalized.slice(4, 6), 16),
  ];
}

/** WCAG 2.x relative luminance — https://www.w3.org/TR/WCAG21/#dfn-relative-luminance */
function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (c: number): number => {
    const srgb = c / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG 2.x contrast ratio — https://www.w3.org/TR/WCAG21/#dfn-contrast-ratio */
function contrastRatio(hexA: string, hexB: string): number {
  const luminanceA = relativeLuminance(hexToRgb(hexA));
  const luminanceB = relativeLuminance(hexToRgb(hexB));
  const lighter = Math.max(luminanceA, luminanceB);
  const darker = Math.min(luminanceA, luminanceB);
  return (lighter + 0.05) / (darker + 0.05);
}

const NORMAL_TEXT_MIN = 4.5;
const UI_COMPONENT_MIN = 3;

describe.each([
  ["dark (default)", ROOT_TOKENS] as const,
  ['light ([data-scheme="light"])', LIGHT_TOKENS] as const,
])("nav color contrast — %s", (_label, mode) => {
  it("inactive nav items (text-foreground) meet 4.5:1 against the menu background (bg-canvas)", () => {
    const ratio = contrastRatio(resolveHex("ds-color-semantic-foreground", mode), resolveHex("ds-color-semantic-canvas", mode));
    expect(ratio).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
  });

  it("group headings and the mobile menu IconButton (text-muted) meet 4.5:1 against the menu background (bg-canvas)", () => {
    const ratio = contrastRatio(resolveHex("ds-color-semantic-muted", mode), resolveHex("ds-color-semantic-canvas", mode));
    expect(ratio).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
  });

  it("the active nav item's text (text-foreground) meets 4.5:1 against its background (bg-surface)", () => {
    const ratio = contrastRatio(
      resolveHex("ds-color-semantic-foreground", mode),
      resolveHex("ds-color-semantic-surface", mode),
    );
    expect(ratio).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
  });

  it("the focus-visible outline color (primary) meets the 3:1 UI-component minimum against the Topbar background", () => {
    const ratio = contrastRatio(resolveHex("ds-color-semantic-primary", mode), resolveHex("ds-color-semantic-canvas", mode));
    expect(ratio).toBeGreaterThanOrEqual(UI_COMPONENT_MIN);
  });
});
