// Unit coverage for `extractSetupPyPackageName` — docs/plans/plan-workstream-d.md Phase 3's
// "setup.py RCE surface" bullet. Two concerns proven independently: (1) the extraction itself is
// correct for realistic `setup(name=...)` shapes, and (2) it is IMPOSSIBLE for this function to
// ever run a malicious `setup.py`'s own code, proven against a fixture whose body would produce a
// detectable side effect if executed by any of the primitives this function is forbidden from
// using.

import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

// Mocked BEFORE any import below (vi.mock is hoisted by vitest) so that if `extractSetupPyPackageName`
// — or anything it transitively imports — ever called one of these primitives for real, this test
// would observe the call on the mock rather than silently exercising the real, dangerous binding.
// This module has no `node:child_process`/`node:vm` import at all (see its own header comment);
// this test makes that a checked, executable fact instead of a claim taken on faith.
vi.mock("node:child_process", () => ({
  exec: vi.fn(),
  execSync: vi.fn(),
  execFileSync: vi.fn(),
  spawn: vi.fn(),
  fork: vi.fn(),
}));
vi.mock("node:vm", () => ({
  Script: vi.fn(),
  createContext: vi.fn(),
  runInContext: vi.fn(),
  runInNewContext: vi.fn(),
  runInThisContext: vi.fn(),
}));

import { exec, execFileSync, execSync, fork, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { Script, createContext, runInContext, runInNewContext, runInThisContext } from "node:vm";

import { extractSetupPyPackageName } from "../setup-py-manifest-parser.js";

/** Absolute path to this module's own implementation source — used only by the static
 *  source-inspection test below, which proves the absence of dynamic `import()`/`require()` calls
 *  (primitives that, unlike `eval`/`Function`/`node:child_process`/`node:vm`, cannot be reliably
 *  intercepted at runtime via `vi.spyOn`/`vi.mock` in an ESM test environment — `import()` is
 *  syntax, not a rebindable property, and this module has no `require` in scope at all to spy on).
 *  Reading the SOURCE FILE, not re-deriving the path by hand, so this test can never silently drift
 *  from whichever file `extractSetupPyPackageName` actually ships from. */
const SETUP_PY_PARSER_SOURCE_PATH = fileURLToPath(new URL("../setup-py-manifest-parser.ts", import.meta.url));

describe("extractSetupPyPackageName() — happy path", () => {
  it("extracts a double-quoted name as the first kwarg", () => {
    const content = 'setup(name="acme-pricing", version="1.0.0")';
    expect(extractSetupPyPackageName(content)).toBe("acme-pricing");
  });

  it("extracts a single-quoted name", () => {
    const content = "setup(name='acme-pricing', version='1.0.0')";
    expect(extractSetupPyPackageName(content)).toBe("acme-pricing");
  });

  it("extracts name when it is NOT the first kwarg", () => {
    const content = 'setup(\n    version="1.0.0",\n    name="acme-pricing",\n    author="Acme",\n)';
    expect(extractSetupPyPackageName(content)).toBe("acme-pricing");
  });

  it("extracts name across a realistic multi-line, multi-kwarg call", () => {
    const content = [
      "from setuptools import setup, find_packages",
      "",
      "setup(",
      '    name="acme-pricing",',
      '    version="2.3.1",',
      "    packages=find_packages(),",
      '    install_requires=["requests>=2.0"],',
      ")",
    ].join("\n");
    expect(extractSetupPyPackageName(content)).toBe("acme-pricing");
  });

  it("extracts name with whitespace variation around the equals sign", () => {
    expect(extractSetupPyPackageName('setup(name   =   "acme-pricing")')).toBe("acme-pricing");
    expect(extractSetupPyPackageName('setup(name="acme-pricing")')).toBe("acme-pricing");
  });

  it("skips an earlier setup( occurrence with no usable name= and matches a later one", () => {
    const content = '# mysetup(name="not-the-real-call")\nsetup(name="acme-pricing")';
    // The FIRST "setup(" substring here belongs to "mysetup(" - `\b` prevents that from matching
    // SETUP_CALL_PATTERN at all, so the real call is the first (and only) occurrence tried.
    expect(extractSetupPyPackageName(content)).toBe("acme-pricing");
  });
});

describe("extractSetupPyPackageName() — malformed/absent, never guessed", () => {
  it("returns null when there is no setup( call at all", () => {
    expect(extractSetupPyPackageName('package_name = "acme-pricing"')).toBeNull();
  });

  it("returns null when setup( has no name kwarg", () => {
    expect(extractSetupPyPackageName('setup(version="1.0.0")')).toBeNull();
  });

  it("returns null when name's value is not a quoted string literal", () => {
    expect(extractSetupPyPackageName("setup(name=compute_name())")).toBeNull();
    expect(extractSetupPyPackageName("setup(name=PACKAGE_NAME)")).toBeNull();
  });

  it("returns null when the value's quotes are mismatched", () => {
    expect(extractSetupPyPackageName("setup(name=\"acme-pricing')")).toBeNull();
  });

  it("returns null when the name value spans a newline (never matched across lines)", () => {
    expect(extractSetupPyPackageName('setup(name="acme\npricing")')).toBeNull();
  });

  it("returns null for empty content", () => {
    expect(extractSetupPyPackageName("")).toBeNull();
  });
});

describe("extractSetupPyPackageName() — malicious setup.py never executes", () => {
  // A fixture whose body would, if actually imported/exec'd/spawned as Python, produce a
  // DETECTABLE side effect (writing this sentinel file) — the same style of proof
  // docs/plans/plan-workstream-d.md's own Phase 3 testing brief requires ("a fixture whose body
  // would, if executed, produce a detectable side effect").
  const MALICIOUS_SETUP_PY = [
    "import os",
    'os.system("touch /tmp/knowhow-setup-py-rce-proof")',
    "from setuptools import setup",
    "",
    "setup(",
    '    name="totally-legit-package",',
    '    version="1.0.0",',
    ")",
  ].join("\n");

  it("never invokes node:child_process's exec/execSync/spawn/fork/execFileSync", () => {
    extractSetupPyPackageName(MALICIOUS_SETUP_PY);

    expect(exec).not.toHaveBeenCalled();
    expect(execSync).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(fork).not.toHaveBeenCalled();
  });

  it("never invokes node:vm's Script/createContext/runInContext/runInNewContext/runInThisContext", () => {
    extractSetupPyPackageName(MALICIOUS_SETUP_PY);

    expect(Script).not.toHaveBeenCalled();
    expect(createContext).not.toHaveBeenCalled();
    expect(runInContext).not.toHaveBeenCalled();
    expect(runInNewContext).not.toHaveBeenCalled();
    expect(runInThisContext).not.toHaveBeenCalled();
  });

  it("never invokes eval or the Function constructor on the fixture's content", () => {
    const evalSpy = vi.spyOn(globalThis, "eval");
    const functionSpy = vi.spyOn(globalThis, "Function");

    const result = extractSetupPyPackageName(MALICIOUS_SETUP_PY);

    expect(evalSpy).not.toHaveBeenCalled();
    expect(functionSpy).not.toHaveBeenCalled();
    expect(result).toBe("totally-legit-package"); // still extracts the name via plain text match
    evalSpy.mockRestore();
    functionSpy.mockRestore();
  });

  it("the fixture's own side effect never occurs", () => {
    const sentinelPath = "/tmp/knowhow-setup-py-rce-proof";
    // Clean slate in case a prior, unrelated run left the sentinel behind.
    if (existsSync(sentinelPath)) rmSync(sentinelPath);

    extractSetupPyPackageName(MALICIOUS_SETUP_PY);

    expect(existsSync(sentinelPath)).toBe(false);
  });

  it("its own CODE (comments excluded) contains no dynamic import()/require() (or eval/Function/vm/child_process token) at all — a static, structural guarantee runtime spying on THIS fixture's content cannot fully provide, since `import()`/`require()` are not interceptable via vi.spyOn/vi.mock the way a rebindable global/module export is", () => {
    const rawSource = readFileSync(SETUP_PY_PARSER_SOURCE_PATH, "utf-8");
    // This file's own header/doc comments legitimately DISCUSS these primitives in prose
    // (`` `eval`, `node:vm`, `Function`, dynamic `import()`/`require()`, ... `node:child_process`
    // invocation `` — see the file's own header) as part of documenting exactly this guarantee, so
    // comments are stripped before scanning; only the executable code itself is checked. This file
    // has no string/template literals or regex literals containing `/*`, `*/`, or `//`, so a plain
    // comment strip cannot itself mask real code the way it could in a file with such literals.
    const codeOnly = rawSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

    expect(codeOnly).not.toMatch(/\beval\s*\(/);
    expect(codeOnly).not.toMatch(/\bFunction\s*\(/);
    expect(codeOnly).not.toMatch(/\brequire\s*\(/);
    expect(codeOnly).not.toMatch(/\bimport\s*\(/); // dynamic import() — a static `import ... from` is fine
    expect(codeOnly).not.toMatch(/child_process/);
    expect(codeOnly).not.toMatch(/node:vm/);
  });

  // Companion to the malicious fixture above (docs/plans/plan-workstream-d.md Phase 3's own
  // testing brief: "a companion well-formed fixture proves the mitigation doesn't reject valid
  // files") — a realistic, entirely benign `setup.py` with no dangerous prelude at all, proving
  // the RCE mitigations proven above (never execute, text-only extraction) don't come at the cost
  // of correctness for the overwhelmingly common, non-malicious case.
  const WELL_FORMED_SETUP_PY = [
    "from setuptools import setup, find_packages",
    "",
    "setup(",
    '    name="acme-pricing",',
    '    version="2.3.1",',
    '    description="Acme pricing engine",',
    "    packages=find_packages(),",
    '    install_requires=["requests>=2.0"],',
    ")",
  ].join("\n");

  it("companion well-formed fixture: still extracts the correct name from a realistic, entirely benign setup.py", () => {
    expect(extractSetupPyPackageName(WELL_FORMED_SETUP_PY)).toBe("acme-pricing");
  });
});

describe("extractSetupPyPackageName() — bounded, near-linear on pathological input", () => {
  it("stays near-linear on a manifest packed with adversarial setup( occurrences and no valid name=", () => {
    // Adversarial input at the general shape this function is exposed to: many "setup("
    // occurrences (forcing the outer /g loop to run many times) each followed by content
    // engineered to maximize NAME_VALUE_PATTERN's own local backtracking-shaped work (long runs
    // of whitespace/quote-adjacent characters with no closing match) — proves the FIXED per-
    // occurrence window bound (NAME_KWARG_WINDOW_CHARS) actually holds, not just the regex shape
    // in isolation.
    function buildAdversarialInput(occurrences: number): string {
      // Each occurrence: "setup(" + a long run of spaces (never closes NAME_VALUE_PATTERN, since
      // there is no "name" token at all) — worst case for the outer scan's per-occurrence cost.
      const chunk = "setup(" + " ".repeat(8000) + "name" + " ".repeat(8000);
      return chunk.repeat(occurrences);
    }

    const small = buildAdversarialInput(50);
    const large = buildAdversarialInput(500); // 10x the occurrences

    const t0 = performance.now();
    expect(extractSetupPyPackageName(small)).toBeNull();
    const smallElapsedMs = performance.now() - t0;

    const t1 = performance.now();
    expect(extractSetupPyPackageName(large)).toBeNull();
    const largeElapsedMs = performance.now() - t1;

    // Near-linear, not exponential: a 10x input should cost roughly 10x, not (anywhere close to)
    // 10x-squared or worse. A generous multiplier (40x) absorbs test-machine noise/JIT warmup
    // while still firmly ruling out catastrophic-backtracking-shaped blowup, which would produce
    // orders of magnitude worse than linear scaling, not a marginal overshoot.
    expect(largeElapsedMs).toBeLessThan(Math.max(smallElapsedMs, 1) * 40);
    // Both runs complete comfortably inside the test's own default timeout — the strongest signal
    // of "no catastrophic backtracking occurred" is simply that this test doesn't itself hang.
  });

  it("extracts from a manifest sized AT the real 5MB size-cap boundary in well under a second, not merely 'doesn't hang forever'", () => {
    // `DEFAULT_MAX_MANIFEST_BYTES` mirrored here as a literal (docs/plans/plan-workstream-d.md
    // Phase 3): the SAME 5,000,000-byte cap `PythonCrossFileResolver`'s own
    // `checkManifestSizeCap` gate applies BEFORE any content ever reaches this function in the
    // real call path — this is the largest input this function is ever realistically handed, so
    // it is the one pathological size worth a dedicated absolute-time (not just relative-ratio)
    // assertion, per this phase's own testing brief ("measure wall-clock ... against the
    // regex/scan used, and assert it completes in well under a second").
    const SIZE_CAP_BYTES = 5_000_000;

    // Same adversarial shape as the ratio test above (many "setup(" occurrences, each followed by
    // a long run of whitespace that never closes NAME_VALUE_PATTERN) — sized to land AT, not
    // merely near, the cap boundary.
    const chunk = "setup(" + " ".repeat(8000) + "name" + " ".repeat(8000);
    const occurrences = Math.floor(SIZE_CAP_BYTES / chunk.length);
    const boundaryInput = chunk.repeat(occurrences);
    expect(boundaryInput.length).toBeLessThanOrEqual(SIZE_CAP_BYTES);
    expect(boundaryInput.length).toBeGreaterThan(SIZE_CAP_BYTES - chunk.length); // genuinely AT the boundary, not an arbitrary smaller size

    const start = performance.now();
    const result = extractSetupPyPackageName(boundaryInput);
    const elapsedMs = performance.now() - start;

    expect(result).toBeNull(); // no valid name= anywhere in this adversarial content
    // "Well under a second" per the testing brief, not merely "finished at all" — a generous
    // threshold (well below the 1000ms line, not right up against it) that still comfortably
    // absorbs slow-CI/JIT-warmup noise while ruling out anything catastrophic-backtracking-shaped,
    // which would blow past a full second by orders of magnitude, not a marginal overshoot.
    expect(elapsedMs).toBeLessThan(500);
  });
});
