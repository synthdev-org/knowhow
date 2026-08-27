// Unit tests for `SYSTEM_CLOCK` (spec-accounts.md; mirrors
// connectors/runtime/src/adapters/scheduler/clock.test.ts exactly — same
// judgment call reversed by that file's own mutation-score fix: a
// "deliberately trivial, no test needed" one-liner still needs a test once
// it's mutated, since `now: () => new Date()` can be replaced by an
// `ObjectLiteral`/`ArrowFunction` mutant that returns `{}`/`undefined`
// without any other suite noticing). `SYSTEM_CLOCK` is the composition
// root's one production `Clock` — it must actually delegate to real
// wall-clock time (`new Date()`), not merely satisfy the `Clock` interface's
// shape. Fakes for `Clock` used elsewhere (e.g. accounts/app use-case tests)
// are exercised in their own suites; this file is the only place the real
// implementation itself gets covered.

import { describe, expect, it } from "vitest";

import { SYSTEM_CLOCK } from "./system-clock.js";

describe("SYSTEM_CLOCK — production Clock backed by real wall-clock time", () => {
  it("now() returns the current wall-clock time as a Date, bounded by Date.now() taken immediately before and after the call", () => {
    const before = Date.now();
    const observed = SYSTEM_CLOCK.now();
    const after = Date.now();

    expect(observed).toBeInstanceOf(Date);
    expect(observed.getTime()).toBeGreaterThanOrEqual(before);
    expect(observed.getTime()).toBeLessThanOrEqual(after);
  });

  it("now() reflects the actual current calendar time, not a fixed/hardcoded epoch", () => {
    const observed = SYSTEM_CLOCK.now();

    // Anchored to real "now" rather than a fixed literal so this doesn't
    // bit-rot; a `{}`/`() => undefined` mutant (or a hardcoded historical
    // date) fails this just as reliably as it fails the bounds check above.
    expect(observed.getFullYear()).toBeGreaterThanOrEqual(new Date().getFullYear());
  });
});
