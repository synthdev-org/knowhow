import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Guards against a regression to package.json's platform-restriction fields
// (plan-deliver-axi-cli.md Phase 5 step 3 / R5.3): npm's own "os"/"cpu"
// fields are the only mechanism gating `npm install -g knowhow-axi` on an
// unsupported platform. Nothing else in this suite exercises a static
// manifest field, so a silent removal would otherwise ship undetected.
const packageJsonPath = fileURLToPath(new URL("../package.json", import.meta.url));
const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));

// os/cpu stay linux/x64 on purpose: the npm tarball ships the single binary the
// `gates` job builds (linux-x64). The four-target binaries are distributed via
// the GitHub Release + /install.sh, not npm.
describe("package.json platform restriction", () => {
  it("restricts install to linux", () => {
    expect(packageJson.os).toEqual(["linux"]);
  });

  it("restricts install to x64", () => {
    expect(packageJson.cpu).toEqual(["x64"]);
  });

  it("exposes the knowhow-axi bin entry pointing at the bundled, Node-runtime-free SEA binary", () => {
    // Not "./dist/cli.js" (plain tsc output) — that file still imports the
    // private, unpublished @knowhow/content-preview and @knowhow/net-guards
    // workspace packages, which a plain `npm install -g knowhow-axi` cannot
    // resolve (code-review finding). scripts/build-binary.ts bundles
    // everything (including those two packages) into one self-contained
    // executable at dist/bin/knowhow-axi, proven by the E2E test to run with
    // no node/npm on PATH — that's the artifact `bin` must point at.
    expect(packageJson.bin).toEqual({ "knowhow-axi": "./dist/bin/knowhow-axi" });
  });

  it("only ships the bundled binary in the published tarball", () => {
    expect(packageJson.files).toEqual(["dist/bin/knowhow-axi"]);
  });

  it("declares no workspace:* (private, unpublishable) packages as runtime dependencies", () => {
    // @knowhow/content-preview and @knowhow/net-guards are bundled into the
    // SEA binary at build time (scripts/build-binary.ts), not resolved at
    // install time — they belong in devDependencies (workspace-local build
    // tooling), never in "dependencies", or `npm install -g knowhow-axi`
    // fails trying to resolve the unpublishable "workspace:*" range.
    for (const range of Object.values(packageJson.dependencies ?? {})) {
      expect(range).not.toBe("workspace:*");
    }
  });
});
