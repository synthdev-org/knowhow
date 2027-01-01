// Registered as vitest.config.ts's `test.setupFiles` — unmounts every
// Testing Library render after each test so successive tests in one file
// (e.g. LoginScreen.test.tsx's `it.each` over error statuses) don't leave
// stale DOM nodes behind that make queries like `getByRole` ambiguous, and
// extends vitest's `expect` with jest-dom's DOM matchers
// (`toBeDisabled`/`toHaveTextContent`/…) used by screen tests.
import "@testing-library/jest-dom/vitest";

import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => {
  cleanup();
});

// Recharts' `ResponsiveContainer` (first exercised by WP3's TimeSeriesChart,
// docs/plans/plan-llm-usage-dashboard.md) bails out of measuring/rendering
// its children entirely whenever `ResizeObserver` is undefined
// (`typeof ResizeObserver === 'undefined'` short-circuits its sizing
// effect) — jsdom has no real implementation. A no-op observer is enough:
// `ResponsiveContainer` only needs the constructor to exist and the
// returned instance's `observe`/`disconnect` methods to be callable: it
// reads the container's *initial* size from `getBoundingClientRect()`
// synchronously (see the same effect), not from the observer callback, on
// first mount.
class ResizeObserverStub {
  observe(): void {
    // no-op: ResponsiveContainer only needs the callable to exist, see comment above
  }
  unobserve(): void {
    // no-op: ResponsiveContainer only needs the callable to exist, see comment above
  }
  disconnect(): void {
    // no-op: ResponsiveContainer only needs the callable to exist, see comment above
  }
}
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
}

// jsdom's layout engine always reports zero-sized boxes — without this,
// every chart's `ResponsiveContainer` computes a 0x0 container and renders
// no series at all, making any chart-content assertion impossible.
if (!("__knowhowRectStubbed" in Element.prototype)) {
  Object.defineProperties(Element.prototype, {
    __knowhowRectStubbed: { value: true },
    // recharts >= 3.11 measures `clientWidth`/`clientHeight`, not `getBoundingClientRect()`.
    clientWidth: { configurable: true, get: () => 600 },
    clientHeight: { configurable: true, get: () => 300 },
    getBoundingClientRect: {
      configurable: true,
      value: () => ({ width: 600, height: 300, top: 0, left: 0, right: 600, bottom: 300, x: 0, y: 0, toJSON() {} }),
    },
  });
}
