// Phase 3 (plan-knowhow-phase-3.md, "Publish packages/crypto and packages/oidc-test-fixtures")
// deliverable: a CI-executable check that a publishable package's declared `files` allowlist
// actually restricts what `npm pack` ships — the plan's own "made executable, not left to manual
// review" requirement, mirroring Phase 1's barrel-restriction test
// (packages/tier1-ports/src/barrel-boundary.test.ts) and tools/boundary-lint-fixture's
// check-tripwire.ts ("prove the enforcement mechanism itself catches what it claims to catch, not
// just that today's real packages happen to look clean").
//
// Runs real `npm pack --dry-run --json` (a real subprocess + real filesystem read, not a mock —
// there is nothing to fake at this boundary) against each of the three packages this repo
// publishes outside its own workspace resolution: @knowhow/crypto, @knowhow/oidc-test-fixtures
// (both given a `files` allowlist by this same change), and @knowhow/tier1-ports (published
// since an earlier phase, included here for completeness per the plan's own instruction, but
// deliberately NOT modified by this change — see the file's own comment below for why its check
// is narrower).
//
// Requires each package's `dist/` to already be built (gitignored build output) — this repo's
// CI always runs `pnpm run typecheck` before `pnpm run test:unit` (.github/workflows/ci.yml), so
// `dist/` is guaranteed to exist by the time this test runs, same precondition every other
// dist-reading test in this repo already relies on.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// tools/ -> repo root
const REPO_ROOT = path.resolve(__dirname, "..");

interface PackedFile {
  path: string;
}
interface PackResult {
  files: PackedFile[];
}

/** Runs `npm pack --dry-run` against a real package directory and returns the shipped file
 *  paths, sorted for order-independent comparison. Never actually publishes anything — --dry-run
 *  only, per this change's own scope (no real registry writes). */
function packedFiles(pkgDir: string): string[] {
  const stdout = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: pkgDir,
    encoding: "utf8",
  });
  const [result] = JSON.parse(stdout) as PackResult[];
  return result.files.map((f) => f.path).sort();
}

/** Filenames that must never appear in a publish, regardless of whether the package declares an
 *  exact `files` allowlist — the "no stray local artifact (.env, coverage output, a fixture with
 *  a plausible-looking key) ships" guarantee named by the plan, applied even to a package that
 *  hasn't (yet) adopted the stronger exact-match check below. */
const SECRET_SHAPED_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\.|$)/i,
  /\.pem$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /(^|\/)coverage\//i,
  /secret/i,
  /private[-_]?key/i,
];

function findSecretShapedFile(files: string[]): string | undefined {
  return files.find((f) => SECRET_SHAPED_PATTERNS.some((pattern) => pattern.test(f)));
}

const CRYPTO_DIR = path.join(REPO_ROOT, "packages/crypto");
const OIDC_TEST_FIXTURES_DIR = path.join(REPO_ROOT, "packages/oidc-test-fixtures");
const TIER1_PORTS_DIR = path.join(REPO_ROOT, "packages/tier1-ports");

// The exact set every consumer of @knowhow/crypto should receive: built dist output, the
// TS source main/types point at (packages/tier1-ports' own precedent — see spec-tier1-sso-
// extraction-port.md), and package.json itself. No test file, no tsconfig.json/tsbuildinfo
// build-cache artifact.
const CRYPTO_EXPECTED_FILES = [
  "dist/aes-256-gcm-buffer-cipher.d.ts",
  "dist/aes-256-gcm-buffer-cipher.js",
  "dist/index.d.ts",
  "dist/index.js",
  "package.json",
  "src/aes-256-gcm-buffer-cipher.ts",
  "src/index.ts",
].sort();

const OIDC_TEST_FIXTURES_EXPECTED_FILES = [
  "dist/index.d.ts",
  "dist/index.js",
  "dist/mock-oidc-provider.d.ts",
  "dist/mock-oidc-provider.js",
  "package.json",
  "src/index.ts",
  "src/mock-oidc-provider.ts",
].sort();

describe("published package `files` allowlists actually restrict npm pack contents", () => {
  it("@knowhow/crypto's npm pack --dry-run output matches its declared files allowlist exactly", () => {
    expect(packedFiles(CRYPTO_DIR)).toEqual(CRYPTO_EXPECTED_FILES);
  });

  it("@knowhow/oidc-test-fixtures's npm pack --dry-run output matches its declared files allowlist exactly", () => {
    expect(packedFiles(OIDC_TEST_FIXTURES_DIR)).toEqual(OIDC_TEST_FIXTURES_EXPECTED_FILES);
  });

  it("neither @knowhow/crypto nor @knowhow/oidc-test-fixtures ships a secret-shaped artifact", () => {
    expect(findSecretShapedFile(packedFiles(CRYPTO_DIR))).toBeUndefined();
    expect(findSecretShapedFile(packedFiles(OIDC_TEST_FIXTURES_DIR))).toBeUndefined();
  });

  // @knowhow/tier1-ports was published in an earlier phase and is explicitly out of scope for
  // this change to modify (plan-knowhow-phase-3.md's own "do NOT touch tier1-ports' own code"
  // instruction). It currently declares NO `files` allowlist at all, so — unlike the two
  // packages above — it cannot be held to an exact-match check here; doing so would either be
  // vacuously true (nothing to check) or require editing a package this change isn't scoped to
  // touch. What CAN be checked without touching it: that it still isn't shipping anything
  // secret-shaped. This is intentionally a weaker guarantee than the two exact-match checks
  // above, and that asymmetry is itself the finding — tier1-ports ships its own test files
  // (src/barrel-boundary.test.ts, dist/barrel-boundary.test.js) and a 60KB+
  // tsconfig.tsbuildinfo build-cache file today, unrestricted, because nothing declares a
  // `files` field for it. Giving it the same treatment as crypto/oidc-test-fixtures is real,
  // valid follow-up work — just not this change's (see scope note above).
  it("@knowhow/tier1-ports does not yet declare a files allowlist, and ships no secret-shaped artifact in the meantime (known gap — narrower guarantee than the exact-match checks above, tracked as follow-up, not fixed here)", () => {
    const files = packedFiles(TIER1_PORTS_DIR);
    expect(findSecretShapedFile(files)).toBeUndefined();
    // Documents today's actual (unrestricted) shape so this test breaks loudly — not silently —
    // the moment someone either adds a files allowlist (a fix, update this test) or lets an
    // actually-new stray file slip in unnoticed (a regression, this test should catch it).
    expect(files).toEqual(
      [
        "dist/barrel-boundary.test.d.ts",
        "dist/barrel-boundary.test.js",
        "dist/index.d.ts",
        "dist/index.js",
        "dist/sso-provider.d.ts",
        "dist/sso-provider.js",
        "package.json",
        "src/barrel-boundary.test.ts",
        "src/index.ts",
        "src/sso-provider.ts",
        "tsconfig.json",
        "tsconfig.tsbuildinfo",
      ].sort(),
    );
  });
});

describe("the allowlist-restriction check is not vacuous (proves it on a deliberately broken fixture package)", () => {
  it("fails to match an exact-match expectation when a stray non-test file leaks into an allowlisted directory", () => {
    // A files allowlist of ["dist", "src", "!**/*.test.ts", ...] only excludes *.test.* — it does
    // NOT, by itself, stop any other unexpected file placed under src/ or dist/ from shipping.
    // This fixture proves that gap is exactly what the exact-match assertions above close: a
    // stray file (e.g. a leaked fixture with a plausible-looking key) still passes the allowlist
    // glob, but fails the exact-match comparison against a maintained expected list.
    const tmpDir = mkdtempSync(path.join(tmpdir(), "publish-allowlist-fixture-"));
    try {
      writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify(
          {
            name: "fixture-pkg",
            version: "0.0.0",
            private: false,
            files: ["dist", "src", "!**/*.test.ts", "!**/*.test.js", "!**/*.test.d.ts"],
          },
          null,
          2,
        ),
      );
      mkdirSync(path.join(tmpDir, "src"));
      writeFileSync(path.join(tmpDir, "src", "index.ts"), "export {};\n");
      // The stray file: not a test file, so the allowlist's negation patterns don't touch it.
      writeFileSync(
        path.join(tmpDir, "src", "leaked-fixture-with-key.ts"),
        'export const LOOKS_LIKE_A_KEY = "AKIAFAKEFAKEFAKEFAKE";\n',
      );

      const actual = packedFiles(tmpDir);
      const intendedExpectedFiles = ["package.json", "src/index.ts"].sort();

      // The stray file really is present in what npm would ship...
      expect(actual).toContain("src/leaked-fixture-with-key.ts");
      // ...which is exactly why an exact-match assertion against the intended file list catches
      // it, proving the check mechanism this file relies on for crypto/oidc-test-fixtures above
      // isn't a rubber stamp.
      expect(actual).not.toEqual(intendedExpectedFiles);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("the secret-shaped-artifact denylist actually flags a fixture .env file and a fixture *_secret.ts file", () => {
    expect(findSecretShapedFile(["dist/index.js", ".env", "src/index.ts"])).toBe(".env");
    expect(findSecretShapedFile(["dist/index.js", "src/client_secret.ts"])).toBe(
      "src/client_secret.ts",
    );
    expect(findSecretShapedFile(["dist/index.js", "coverage/lcov.info"])).toBe(
      "coverage/lcov.info",
    );
    expect(findSecretShapedFile(["dist/index.js", "src/index.ts"])).toBeUndefined();
  });
});
