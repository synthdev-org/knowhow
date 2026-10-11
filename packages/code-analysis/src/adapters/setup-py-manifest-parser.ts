// Pure, bounded, text-only extraction of the package name declared by a Python `setup.py`'s
// `setup(name=...)` call (docs/plans/plan-workstream-d.md Phase 3 — the "setup.py RCE surface"
// Security review bullet). `setup.py` is EXECUTABLE Python source, a genuine RCE surface if
// handled naively — this module never reads its content via `import`, `exec`, `eval`,
// `node:vm`, `Function`, dynamic `import()`/`require()`, or any `node:child_process` invocation
// (`exec`/`execSync`/`spawn`/`fork`), and never will: the package name is extracted via bounded
// text/regex matching ONLY, treating the content as opaque bytes, never as code to run. This file
// has zero I/O and zero dependencies beyond the two regexes below — it is safe to unit-test
// directly (`__tests__/setup-py-manifest-parser.test.ts`) without ever touching a worker thread,
// even though the real call path (`PythonCrossFileResolver.extractCandidateName` ->
// `ManifestExtractionRunner.extractManifestName` -> `packages/indexing`'s worker-thread adapter)
// additionally runs this function OFF the main thread, behind a wall-clock watchdog, as
// defense-in-depth on top of (not instead of) this function's own provable boundedness — see that
// adapter's own header comment for why both layers exist.
//
// NON-BACKTRACKING-SAFE BY CONSTRUCTION (not just "unlikely to be slow"): both regexes below use
// ONLY bounded quantifiers (`{0,N}`/`{1,N}`, never `*`/`+`) over character classes that never
// overlap with each other or with the pattern's own delimiters, and NEITHER regex nests one
// quantified group inside another (the classic `(a+)+`/`(a|aa)+`-shaped catastrophic-backtracking
// case). A regex engine backtracks expensively only when it has MULTIPLE ways to partition the
// same input across ambiguous quantifiers/alternations; here every quantified span consumes a
// character class that is the complement of (or disjoint from) whatever ends it, so each position
// has exactly one way to be consumed — there is nothing to backtrack INTO. Additionally,
// `SETUP_CALL_PATTERN`'s per-occurrence work is capped by slicing a small, FIXED-size window
// (`NAME_KWARG_WINDOW_CHARS`) out of the manifest before ever running `NAME_VALUE_PATTERN`
// against it, so even a manifest that is one giant pathological `setup(` call still only ever
// pays for `NAME_KWARG_WINDOW_CHARS` worth of `NAME_VALUE_PATTERN` work per occurrence — the
// overall cost is O(occurrences of "setup(") * O(NAME_KWARG_WINDOW_CHARS), which is itself
// bounded by O(content.length), i.e. linear in the manifest's own size (which
// `checkManifestSizeCap` already caps separately, at the call site, before this function ever
// runs). Proven empirically too, not just argued: see this file's own pathological-input test
// (`__tests__/setup-py-manifest-parser.test.ts`), which feeds a crafted worst-case input at the
// size cap's boundary and asserts a near-linear wall-clock ratio against a much smaller input.

/** Matches the literal `setup(` call token — bounded whitespace between `setup` and `(` (real
 *  `setup.py` files never have more than a few spaces there; `{0,20}` is generous headroom, not a
 *  guess). `\b` avoids matching a substring like `mysetup(` or `setuptools_setup(`. Global so
 *  every occurrence in the manifest is tried in document order — a `setup(` appearing inside a
 *  comment or an unrelated string before the real call is simply a window that yields no `name=`
 *  match and is skipped, never a reason to stop scanning. */
const SETUP_CALL_PATTERN = /\bsetup\s{0,20}\(/g;

/** How far past a `setup(` occurrence this function looks for a `name=` kwarg. Real-world
 *  `setup.py` files declare well under a few hundred characters of kwargs before `name=`
 *  (regardless of whether `name` is the first kwarg or appears after `version=`, `author=`, etc.,
 *  possibly formatted across multiple lines) — 4096 is generous headroom for that, while still
 *  being a small, FIXED bound so this function's per-occurrence cost never scales with the whole
 *  manifest's own size (see this file's own header comment). */
const NAME_KWARG_WINDOW_CHARS = 4096;

/** Matches `name = "<value>"` / `name='<value>'` with bounded whitespace around `=` (`{0,20}`,
 *  same headroom reasoning as `SETUP_CALL_PATTERN`) and a bounded, single-line value
 *  (`[^'"\n]{1,214}` — 214 is generous headroom above PyPI's own 214-character package-name
 *  limit; a value that runs past this bound, or spans a newline, or never closes its own quote,
 *  simply fails to match — dropped, never guessed at, same convention as every other resolver's
 *  own "ambiguous or unmatchable -> null" rule). The backreference (`\1`) requires the SAME quote
 *  character to close the value, so `name = "foo'` (mismatched quotes) does not match. */
const NAME_VALUE_PATTERN = /\bname\s{0,20}=\s{0,20}(['"])([^'"\n]{1,214})\1/;

/**
 * Extracts the package name from a `setup(name=..., ...)` call's own literal text, or `null` when
 * no such call/kwarg is found (malformed, absent, or the `name` value isn't a simple quoted
 * string literal — e.g. `name=compute_name()` or `name=PACKAGE_NAME` never match, since matching
 * would mean actually evaluating Python to know the real value, which this function will never
 * do). Never throws for a content-shape reason — every regex here is applied with bounded
 * quantifiers over a bounded window, so there is no failure mode beyond "no match found".
 */
export function extractSetupPyPackageName(content: string): string | null {
  SETUP_CALL_PATTERN.lastIndex = 0;
  let callMatch: RegExpExecArray | null;
  while ((callMatch = SETUP_CALL_PATTERN.exec(content)) !== null) {
    const windowStart = callMatch.index + callMatch[0].length;
    const window = content.slice(windowStart, windowStart + NAME_KWARG_WINDOW_CHARS);
    const nameMatch = NAME_VALUE_PATTERN.exec(window);
    if (nameMatch && nameMatch[2]!.length > 0) {
      return nameMatch[2]!;
    }
    // This occurrence's window had no usable name= — keep scanning for a LATER setup( occurrence
    // rather than giving up (SETUP_CALL_PATTERN's own `/g` flag naturally continues from here).
  }
  return null;
}
