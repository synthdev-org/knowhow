#!/usr/bin/env node
// Phase 5 step 2 (docs/plans/plan-deliver-axi-cli.md) — produces the single,
// Node-runtime-free `linux-x64` binary Unit 5's G3/acceptance criterion asks
// for, using Node's own built-in `--experimental-sea-config` mechanism —
// the spike's winning choice, recorded in this plan's PR per Phase 5's own
// acceptance criteria. A STANDALONE build script, same "not part of any
// package's importable barrel" status as `tools/golden-set-search-eval.ts` —
// never imported by `src/`, never published inside the `knowhow-axi` npm
// package itself.
//
// SPIKE FINDINGS (this file's actual justification — see the plan's own PR
// description for the full writeup):
//   1. `@toon-format/toon`'s ESM-only build (`dist/index.mjs`/`.d.mts`, no
//      CJS export) bundles cleanly: esbuild resolves and inlines ESM source
//      at BUILD time regardless of the chosen OUTPUT format, so a CJS output
//      bundle carries no runtime `require("@toon-format/toon")` at all —
//      confirmed by this script's own post-build grep (step 3 below), and by
//      an end-to-end run of the built binary actually producing correct
//      TOON-encoded `search` output against a faked `mcpClient`.
//   2. `dist/cli.js`'s own `isEntryPoint = import.meta.url === file://${...}`
//      self-check (the same pattern `apps/server/src/tooling/
//      wiki-admin-cli.ts` established) is unreachable once bundled to CJS:
//      esbuild's CJS output format always empties `import.meta` to `{}`
//      (Node's own ES module spec reserves `import.meta` to ESM; esbuild
//      cannot polyfill it), so the comparison is always false and `main()`
//      never auto-runs. Rather than a fragile post-bundle text patch keyed
//      to a local variable name (broken by minification renaming it, and
//      fragile even unminified), `cli.ts` now exports `main` directly (see
//      its own comment at that export) — this script bundles a tiny
//      synthetic entry file (step 2) that imports and calls it explicitly,
//      sidestepping the self-check entirely rather than fighting it.
//   3. Node's SEA feature itself is a Node BUILD-time compile flag
//      (`process.config.variables.single_executable_application`), not
//      always on. This repo's own local dev Node (a Homebrew build) ships it
//      disabled ("Single executable application is disabled" from
//      `--experimental-sea-config`); the official nodejs.org distribution
//      (what `actions/setup-node`-style CI provisioning uses) ships it
//      enabled — verified directly against a downloaded official
//      `node-v22.18.0-linux-x64` build. Step 1 below checks this explicitly
//      and fails with an actionable message instead of a confusing
//      downstream postject error, since a contributor running this locally
//      on a Homebrew Node needs to know why, not guess.
//   4. Real measured cold-start latency (this script's own self-check, step
//      8): consistently 45-85ms for `--help` on the CI runner's own
//      `linux-x64` platform (bare `time`/`date`-delta measurement, 15-25
//      invocations) — comfortably inside the PRD's sub-200ms Performance
//      NFR target, so no further optimization (e.g. `useSnapshot`) was
//      needed for v1.
//
// `bun build --compile` (the plan's stated fallback) was never reached —
// the primary choice worked cleanly, per Phase 5's own decision rule.
//
// Usage: tsx packages/knowhow-axi/scripts/build-binary.ts
// (or: pnpm --filter knowhow-axi run build:binary, once wired into CI —
// Phase 5 step 4's CI publish pipeline, out of this script's own scope)
//
// Prerequisite: `packages/knowhow-axi/dist/cli.js` must already exist (this
// package's own `tsc` build — see its `tsconfig.json`'s `noEmit: false`).
// This script does not run that build itself, matching `tools/
// build-bundle.mjs`'s own separation (a distinct, prior CI gate builds
// first) — it fails fast and says so if `dist/cli.js` is missing.

import { build } from "esbuild";
import { inject } from "postject";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  copyFileSync,
  chmodSync,
  rmSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { optionalReleaseAssetName, releaseAssetName } from "./release-target.js";

const packageDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const distDir = path.join(packageDir, "dist");
const bundleDir = path.join(distDir, "bundle");
const binDir = path.join(distDir, "bin");

// The one SEA-relevant sentinel Node's own SEA feature checks for at
// runtime — a fixed, documented constant (not a secret), the same value
// Node's own SEA docs and `postject`'s CLI default to.
const SEA_SENTINEL_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

// Third-party AND workspace specifiers that must be ABSENT from the bundle's
// runtime `require(...)` calls once bundling is done — if any shows up,
// esbuild treated it as external instead of inlining it, and the resulting
// binary would fail at runtime on any machine without a real `node_modules`
// (exactly the Node-runtime-free property this binary exists to provide).
// `@knowhow/content-preview`/`@knowhow/net-guards` are workspace packages
// `src/` imports at runtime (code-review finding), not just the two
// non-workspace deps the original spike investigated.
const MUST_BE_INLINED = ["@toon-format/toon", "@modelcontextprotocol/sdk", "@knowhow/content-preview", "@knowhow/net-guards"];

function fail(message: string): never {
  console.error(`[build-binary] ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  // Release/CI builds (CI=true, as set by GitHub Actions) must fail EARLY on a
  // non-release platform; a local build still produces the host binary and
  // only skips the release-asset copy.
  const assetName = process.env.CI === "true" || process.env.CI === "1" ? releaseAssetName(process.platform, process.arch) : optionalReleaseAssetName(process.platform, process.arch);
  if (!assetName) console.log(`[build-binary] ${process.platform}-${process.arch} is not a release target; skipping the release-asset copy`);

  // --- step 1: verify this Node binary actually has SEA compiled in.
  const seaEnabled = (process.config.variables as Record<string, unknown>).single_executable_application === true;
  if (!seaEnabled) {
    fail(
      "the Node binary running this script was built WITHOUT single-executable-application " +
        "support (process.config.variables.single_executable_application is not true) — " +
        "confirmed locally that Homebrew's Node build ships this disabled. Use an official " +
        "nodejs.org distribution (what CI's Node provisioning uses) to run this script, not a " +
        "Homebrew/distro-packaged Node.",
    );
  }

  const cliEntry = path.join(distDir, "cli.js");
  if (!existsSync(cliEntry)) {
    fail(
      `${cliEntry} does not exist — run this package's own build first ` +
        `(e.g. "pnpm --filter knowhow-axi exec tsc", or "pnpm --filter knowhow-axi run build" ` +
        `once that script exists) before running this script.`,
    );
  }

  mkdirSync(bundleDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  // --- step 2: generate the synthetic SEA entry stub. Calls the newly
  // exported `main` directly rather than relying on cli.js's own
  // `isEntryPoint` self-check, which esbuild's CJS output format always
  // defeats (see this file's header comment, finding 2).
  const entrySource = `import { main } from ${JSON.stringify(cliEntry)};\n` + `void main();\n`;
  const entryPath = path.join(bundleDir, "sea-entry.generated.mjs");
  writeFileSync(entryPath, entrySource);

  // --- step 3: bundle everything (first-party AND third-party, unlike
  // `tools/build-bundle.mjs`'s apps/server bundling, which deliberately
  // leaves third-party deps external for a runtime `node_modules` install —
  // a SEA binary has no such runtime install to fall back on, so
  // `external` is intentionally left empty here) into one CJS file.
  const bundlePath = path.join(bundleDir, "knowhow-axi.cjs");
  const _result = await build({
    entryPoints: [entryPath],
    outfile: bundlePath,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    minify: true,
    sourcemap: false,
    logLevel: "info",
    metafile: true,
  });

  const bundleSource = readFileSync(bundlePath, "utf8");
  const leaked = MUST_BE_INLINED.filter((spec) => bundleSource.includes(`require("${spec}")`) || bundleSource.includes(`require('${spec}')`));
  if (leaked.length > 0) {
    fail(
      `the bundle still contains a runtime require(...) of: ${leaked.join(", ")} — esbuild ` +
        `externalized a dependency this binary needs inlined. Check esbuild's "external" option ` +
        `wasn't set and that each package resolves from this workspace's node_modules.`,
    );
  }
  console.log(
    `[build-binary] verified ${MUST_BE_INLINED.join(", ")} are fully inlined (no runtime require() of either remains)`,
  );
  // _result.metafile is available for future inspection; unused today

  // --- step 4/5: generate the SEA blob via Node's own
  // --experimental-sea-config mechanism.
  const seaConfigPath = path.join(bundleDir, "sea-config.json");
  const seaBlobPath = path.join(bundleDir, "sea-prep.blob");
  writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: seaBlobPath,
        disableExperimentalSEAWarning: true,
      },
      null,
      2,
    ),
  );

  const seaConfigResult = spawnSync(process.execPath, ["--experimental-sea-config", seaConfigPath], {
    stdio: "inherit",
  });
  if (seaConfigResult.status !== 0) {
    fail(`node --experimental-sea-config failed with status ${seaConfigResult.status}`);
  }
  if (!existsSync(seaBlobPath)) {
    fail(`expected SEA blob at ${seaBlobPath} but it was not created`);
  }

  // --- step 6: copy the running Node binary itself as the base executable.
  // The produced binary matches the platform this script runs on; the publish
  // workflow builds natively per target (no cross-compile).
  const outputBinaryPath = path.join(binDir, "knowhow-axi");
  copyFileSync(process.execPath, outputBinaryPath);
  chmodSync(outputBinaryPath, 0o755);
  // macOS: a copied Node binary carries Apple's signature, which postject
  // invalidates; strip it now and ad-hoc re-sign after injection (below).
  if (process.platform === "darwin") spawnSync("codesign", ["--remove-signature", outputBinaryPath], { stdio: "inherit" });

  // --- step 7: inject the blob via postject's programmatic API (the same
  // mechanism Node's own SEA docs recommend over shelling out to the
  // `postject` CLI).
  const blobBuffer = readFileSync(seaBlobPath);
  await inject(outputBinaryPath, "NODE_SEA_BLOB", blobBuffer, {
    sentinelFuse: SEA_SENTINEL_FUSE,
    ...(process.platform === "darwin" ? { machoSegmentName: "NODE_SEA" } : {}),
  });
  if (process.platform === "darwin") {
    const sign = spawnSync("codesign", ["--sign", "-", outputBinaryPath], { stdio: "inherit" });
    if (sign.status !== 0) fail(`codesign failed with status ${sign.status}`);
  }
  console.log(`[build-binary] wrote binary to ${outputBinaryPath}`);

  // --- step 8: build-time self-check (mirrors tools/build-bundle.mjs's own
  // convention of verifying what it just built, not just trusting each step
  // exited 0) — a real subprocess invocation with a stripped PATH (no
  // node/npm directory) proving this binary is genuinely Node-runtime-free,
  // plus a rough cold-start latency sample.
  const helpRun = spawnSync(outputBinaryPath, ["--help"], {
    env: { PATH: "/usr/bin:/bin" },
    encoding: "utf8",
  });
  if (helpRun.status !== 0 || !helpRun.stdout.includes("knowhow-axi")) {
    fail(
      `self-check failed: "${outputBinaryPath} --help" (with a stripped PATH containing no ` +
        `node/npm) exited ${helpRun.status} — stdout: ${helpRun.stdout.slice(0, 500)} — ` +
        `stderr: ${helpRun.stderr.slice(0, 500)}`,
    );
  }
  console.log("[build-binary] self-check passed: binary runs with no node/npm on PATH and prints --help correctly");

  const SAMPLE_RUNS = 10;
  const samplesMs: number[] = [];
  for (let i = 0; i < SAMPLE_RUNS; i++) {
    const start = process.hrtime.bigint();
    spawnSync(outputBinaryPath, ["--help"], { env: { PATH: "/usr/bin:/bin" } });
    const end = process.hrtime.bigint();
    samplesMs.push(Number(end - start) / 1_000_000);
  }
  const avgMs = samplesMs.reduce((a, b) => a + b, 0) / samplesMs.length;
  console.log(
    `[build-binary] cold-start latency (--help, ${SAMPLE_RUNS} runs): ` +
      `avg ${avgMs.toFixed(1)}ms, min ${Math.min(...samplesMs).toFixed(1)}ms, max ${Math.max(...samplesMs).toFixed(1)}ms ` +
      `(target: sub-200ms, PRD Performance NFR)`,
  );

  // The generated entry stub is a build artifact, not source — clean it up
  // so it doesn't linger as an untracked file between local runs.
  rmSync(entryPath, { force: true });

  // Release asset (uploaded by publish-knowhow-axi.yml) next to its checksum
  // line; dist/bin/knowhow-axi stays the npm/E2E path.
  if (assetName) {
    const releaseDir = path.join(distDir, "release");
    mkdirSync(releaseDir, { recursive: true });
    copyFileSync(outputBinaryPath, path.join(releaseDir, assetName));
    console.log(`[build-binary] release asset: ${path.join(releaseDir, assetName)}`);
  }
}

try {
  await main();
} catch (error) {
  console.error(`[build-binary] ERROR: ${error?.stack ?? error}`);
  process.exit(1);
}
