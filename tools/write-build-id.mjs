// Writes `<bundleDir>/build-id` at image build time (docs/plans/plan-workstream-7.md D16).
// build id = sha256 over the sorted (relative path, sha256) list of every OTHER file under the
// bundle directory, so changed bundled code necessarily changes the id (nothing human-set).
// The runtime reads the file once at startup (apps/server/src/config/build-id.ts).
//
// Usage: node tools/write-build-id.mjs <bundleDir>
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BUILD_ID_FILENAME = "build-id";

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(full, base));
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join("/"));
    }
  }
  return out;
}

/** Pure over directory contents; excludes the build-id file itself. Path-sorted for determinism. */
export function computeBuildId(bundleDir) {
  const files = listFiles(bundleDir)
    .filter((rel) => rel !== BUILD_ID_FILENAME)
    .sort();
  const hash = createHash("sha256");
  for (const rel of files) {
    const fileHash = createHash("sha256").update(readFileSync(path.join(bundleDir, rel))).digest("hex");
    hash.update(JSON.stringify([rel, fileHash]));
    hash.update("\n");
  }
  return hash.digest("hex");
}

export function writeBuildId(bundleDir) {
  const id = computeBuildId(bundleDir);
  writeFileSync(path.join(bundleDir, BUILD_ID_FILENAME), id);
  return id;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: node tools/write-build-id.mjs <bundleDir>");
    process.exit(2);
  }
  console.log(`build-id ${writeBuildId(dir)}`);
}
