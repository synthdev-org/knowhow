// Reads the image-derived build id once at startup (docs/plans/plan-workstream-7.md D16). The
// Dockerfile build stage writes `dist/bundle/build-id` (tools/write-build-id.mjs); a non-image run
// (tsx, dev) has no such file, so the id is the empty string and consumers treat it as "unset".

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function readBuildId(filePath: string, read: (p: string) => string = (p) => readFileSync(p, "utf8")): string {
  try {
    return read(filePath).trim();
  } catch {
    return "";
  }
}

/** tools/write-build-id.mjs writes this filename next to the bundled main.js (Dockerfile). */
export const BUILD_ID_FILENAME = "build-id";

/** Path of the build-id file for a module living in the bundle dir (main.ts's import.meta.url). */
export function buildIdPath(moduleUrl: string): string {
  return fileURLToPath(new URL(`./${BUILD_ID_FILENAME}`, moduleUrl));
}

/** First 8 hex of sha256(salt): the only salt-derived value that may be logged. */
export function dedupSaltId(salt: string): string {
  return createHash("sha256").update(salt).digest("hex").slice(0, 8);
}
