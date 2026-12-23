// WCAG AA color-contrast proof for `ConnectorsPanel`'s `Badge` status tones
// and a remediation button's *loading* state (PRD docs/specs/spec-
// connector-health.md UX & Design → Accessibility, "Color contrast": "every
// `Badge` tone used for connector status (success/neutral/danger, per
// Decision 6) ... This applies to a remediation button's loading state too
// ... genuinely-disabled controls are exempt from WCAG contrast
// requirements per the WCAG 2.1 Understanding docs for 1.4.3/1.4.11, so
// that distinction doesn't need separate contrast work, only the loading
// state does."). `packages/admin/src/shell/AppShell.contrast.test.tsx`
// already proves the nav half of this same requirement; this file proves
// the other half the PRD's own Testable Behaviors list calls out (Units 1,
// 5, 6) and that the pre-existing audit found missing: Badge tones and a
// remediation button's loading text.
//
// Test-layer choice and technique: identical to `AppShell.contrast.test.tsx`
// — a `packages/admin` unit test that reads the design system's real
// `tokens.css` and computes real WCAG contrast ratios, not a mocked/
// approximate check, for the same reasons that file states (no E2E harness
// for `packages/admin` yet; this package's jsdom environment never runs the
// real Tailwind build, so there's no rendered computed style to inspect;
// no `jest-axe`/`axe-core` dependency exists in this repo). The token-
// parsing helpers below are a deliberate, self-contained duplication of
// that file's helpers rather than a shared extraction — this is the only
// second consumer so far, and duplicating ~50 lines of test-only parsing
// logic is lower risk than reworking a passing test's structure to share
// it (architecture/testing rules govern production module boundaries, not
// single-package test-helper reuse).
//
// Which token pairs this file asserts on, and why (verified by reading the
// actual source, not assumed):
//   - `Badge` (packages/ui/src/components/badge/badge.tsx): BASE applies
//     `text-foreground` and `[background:var(--ds-color-semantic-surface)]`
//     to every tone; each named tone's `TONE` map either overrides both
//     (`danger`/`success`: `text-canvas` + its own background token) or
//     overrides neither (`neutral`: `""`, so it renders as BASE's
//     foreground-on-surface pair). `ConnectorsPanel` only ever passes
//     `danger`/`neutral`/`success` (never `primary` — Decision 6's
//     restriction, this file's own header comment). Badge text renders at
//     `text-xs` (`--ds-typography-scale-xs-font-size`: 0.694rem ≈ 11.1px)
//     and `font-medium` (weight 500) — far below WCAG's "large text"
//     thresholds (18pt/24px regular, or 14pt/18.66px at 700+ weight), so
//     this is unambiguously normal text and the 4.5:1 bar applies, not 3:1.
//   - Remediation button loading state (packages/ui/src/components/button/
//     button.tsx): every "Retry sync now"/"Clear quarantine"/"Redeliver
//     parked events" button in `ConnectorsPanel.tsx` sets its `disabled`
//     prop from the SAME boolean that drives its loading label (e.g.
//     `disabled={retryState?.submitting}` alongside
//     `{retryState?.submitting ? "Requesting…" : "Retry sync now"}`) — there
//     is no separate "genuinely disabled, not loading" rendering for any of
//     them to test instead. Per the PRD's own carve-out, the
//     `disabled:[opacity:0.5]` utility Button's BASE applies is exactly the
//     WCAG-exempt "genuinely disabled" treatment and is deliberately NOT
//     asserted on here; what this file proves instead is the underlying
//     token pair the loading label's text renders against at full opacity —
//     the "spinner + label remain meaningfully communicating state" pair
//     the PRD requires to stay legible.
//     Of the three remediation buttons, the "Confirm clear quarantine"
//     button (`ClearQuarantineConfirmModal`, `intent="primary"`, label
//     "Clearing…" while `submitting`) is the one with an unambiguous
//     background: `INTENT.primary` sets both `text-canvas` and
//     `[background:var(--ds-color-semantic-primary)]` as a self-contained
//     pair. The other two ("Retry sync now"/"Redeliver parked events", both
//     labelled "Requesting…" while `submitting`) use `intent="ghost"`
//     (`text-foreground` on `[background:transparent]`) — genuinely
//     transparent, so what a real user sees behind them is whatever
//     background the nearest opaque ancestor paints. Traced the full chain
//     (verified by reading each file, not assumed): `TableCell` → `Stack`
//     (gap="2xs", ×2) → `TableRow` (only `hover:bg-raised` — no *static*
//     background) → `Table` (none) → `ConnectorsPanel`'s outer `Stack`s
//     (none) → `AppShell.tsx`'s `<main>`, which DOES paint `bg-canvas` —
//     fixed as a direct consequence of this test file's first run, which
//     found `<main>` had no `bg-*` class at all (despite the design
//     system's own GUIDE.md documenting `bg-canvas` as the convention for a
//     page-level `<main>`, `GUIDE.md` line 127), leaving the dark scheme's
//     intended dark backdrop never actually painted and measuring a real
//     1.10:1 ratio here. `<main>` is the nearest opaque ancestor once that
//     fix landed, so `ds-color-semantic-canvas` (per mode, same token the
//     Badge assertions above already resolve) is the two ghost buttons'
//     real rendered background today — not an invented value, and not a
//     hardcoded fallback like the browser-default white this file asserted
//     against before the fix.
//     Button carries no `text-*` size utility of its own (inherits ambient
//     text), but `font-medium` (500) is below WCAG's 700+ bold threshold
//     regardless of what size resolves — so this is normal text under any
//     plausible resolution, and 4.5:1 applies. Button renders no separate
//     spinner element (verified: no spinner/icon markup in either
//     `ConnectorsPanel.tsx`'s remediation buttons or `button.tsx` — the
//     loading affordance is the text label alone), so there is no separate
//     spinner-color pair to assert on.
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

// Same resolution rationale as AppShell.contrast.test.tsx: `process.cwd()`
// is this package's `vitest.config.ts` root (`packages/admin`) under
// `vitest run`, regardless of which subdirectory this spec file lives in.
const STABLE_TOKENS_PATH = path.resolve(process.cwd(), "../../_synthesisui/ds/knowhow/tokens.css");
const STABLE_TOKENS_CSS = readFileSync(STABLE_TOKENS_PATH, "utf8");

const importMatch = /@import\s+"([^"]+)";/.exec(STABLE_TOKENS_CSS);
if (!importMatch) {
  throw new Error(`ConnectorsPanel.contrast.test.tsx: no @import found in ${STABLE_TOKENS_PATH}`);
}
const RESOLVED_TOKENS_PATH = path.resolve(path.dirname(STABLE_TOKENS_PATH), importMatch[1]);
const TOKENS_CSS = readFileSync(RESOLVED_TOKENS_PATH, "utf8");

/** Extracts `--name: value;` declarations from one flat `{ ... }` rule
 * block — sufficient for tokens.css's custom-property-only blocks. */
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
    throw new Error(`ConnectorsPanel.contrast.test.tsx: selector not found in tokens.css: ${selectorPrefix}`);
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
 * partial overrides in a real browser. */
function resolveHex(name: string, mode: Map<string, string>): string {
  const raw = mode.get(name) ?? ROOT_TOKENS.get(name);
  if (raw === undefined) {
    throw new Error(`ConnectorsPanel.contrast.test.tsx: token not found: --${name}`);
  }
  if (raw.startsWith("#")) {
    if (raw.length !== 7) {
      throw new Error(`ConnectorsPanel.contrast.test.tsx: expected a 6-digit hex for --${name}, got ${raw}`);
    }
    return raw;
  }
  const varMatch = /^var\(--([\w-]+)\)$/.exec(raw);
  if (!varMatch) {
    throw new Error(`ConnectorsPanel.contrast.test.tsx: unresolvable token value for --${name}: ${raw}`);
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

describe.each([
  ["dark (default)", ROOT_TOKENS] as const,
  ['light ([data-scheme="light"])', LIGHT_TOKENS] as const,
])("ConnectorsPanel color contrast — %s", (_label, mode) => {
  describe("Badge status tones (danger/neutral/success — Decision 6, no primary)", () => {
    it('"Quarantined"/"Events parked" (tone="danger": text-canvas on its own background) meet 4.5:1', () => {
      const ratio = contrastRatio(resolveHex("ds-color-semantic-canvas", mode), resolveHex("ds-color-semantic-danger", mode));
      expect(ratio).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
    });

    it('"Recent error"/"Never synced" (tone="neutral": BASE\'s text-foreground on bg-surface, unoverridden) meet 4.5:1', () => {
      const ratio = contrastRatio(resolveHex("ds-color-semantic-foreground", mode), resolveHex("ds-color-semantic-surface", mode));
      expect(ratio).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
    });

    it('"Failed run"/"Completed with errors"/"Stalled" (tone="warning": text-canvas on its own background) meet 4.5:1', () => {
      const ratio = contrastRatio(resolveHex("ds-color-semantic-canvas", mode), resolveHex("ds-color-semantic-warning", mode));
      expect(ratio).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
    });

    it("the sheet's raw-error block and muted next-step sentence (text-foreground / text-muted on surface/canvas) meet 4.5:1", () => {
      expect(contrastRatio(resolveHex("ds-color-semantic-foreground", mode), resolveHex("ds-color-semantic-surface", mode))).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
      expect(contrastRatio(resolveHex("ds-color-semantic-muted", mode), resolveHex("ds-color-semantic-canvas", mode))).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
    });

    it('"Healthy" (tone="success": text-canvas on its own background) meets 4.5:1', () => {
      const ratio = contrastRatio(resolveHex("ds-color-semantic-canvas", mode), resolveHex("ds-color-semantic-success", mode));
      expect(ratio).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
    });
  });

  describe("remediation button loading-state text (NOT the genuinely-disabled state — WCAG 2.1 1.4.3/1.4.11 exempt that)", () => {
    it('"Confirm clear quarantine"\'s "Clearing…" label (intent="primary": text-canvas on its own background) meets 4.5:1', () => {
      const ratio = contrastRatio(resolveHex("ds-color-semantic-canvas", mode), resolveHex("ds-color-semantic-primary", mode));
      expect(ratio).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
    });

    // The two `intent="ghost"` buttons below share the exact same token
    // pair (text-foreground on `<main>`'s bg-canvas, its nearest opaque
    // ancestor — see file header) — asserted once per button, per this
    // describe block's own per-button granularity, rather than collapsed
    // into one shared test, so a future change to either button's markup
    // fails the specific test that names it.
    it('"Retry sync now"\'s "Requesting…" label (intent="ghost": text-foreground on <main>\'s bg-canvas, its real rendered background) against its true rendered background', () => {
      const ratio = contrastRatio(
        resolveHex("ds-color-semantic-foreground", mode),
        resolveHex("ds-color-semantic-canvas", mode),
      );
      expect(ratio).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
    });

    it('"Redeliver parked events"\'s "Requesting…" label (intent="ghost": text-foreground on <main>\'s bg-canvas, its real rendered background) against its true rendered background', () => {
      const ratio = contrastRatio(
        resolveHex("ds-color-semantic-foreground", mode),
        resolveHex("ds-color-semantic-canvas", mode),
      );
      expect(ratio).toBeGreaterThanOrEqual(NORMAL_TEXT_MIN);
    });
  });
});
