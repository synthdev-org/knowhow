import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

// @ts-expect-error untyped .mjs build tool
import { writeBuildId } from "../../../../tools/write-build-id.mjs";
import { BUILD_ID_FILENAME, buildIdPath, dedupSaltId, readBuildId } from "./build-id.js";

describe("readBuildId", () => {
  it("returns the trimmed file contents", () => {
    expect(readBuildId("/x", () => "abc123\n")).toBe("abc123");
  });

  it("returns an empty id when the file is missing", () => {
    expect(
      readBuildId("/x", () => {
        throw new Error("ENOENT");
      }),
    ).toBe("");
  });
});

describe("build-id wiring", () => {
  it("the reader resolves the file write-build-id.mjs writes next to the bundled main.js", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bundle-"));
    try {
      writeFileSync(path.join(dir, "main.js"), "x");
      const id = writeBuildId(dir);
      const resolved = buildIdPath(pathToFileURL(path.join(dir, "main.js")).href);
      expect(resolved).toBe(path.join(dir, BUILD_ID_FILENAME));
      expect(readBuildId(resolved)).toBe(id);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the Dockerfile writes the id into the same dist/bundle dir the runtime stage runs main.js from", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
    const docker = readFileSync(path.join(root, "Dockerfile"), "utf8");
    const step = /RUN node tools\/write-build-id\.mjs "([^"]+)"/.exec(docker);
    expect(step?.[1]).toBe("apps/${APP_NAME}/dist/selected-runtime-root/apps/${APP_NAME}/dist/bundle");
    // runtime stage: selected-runtime-root is copied to /app, cwd /app/apps/<app>, CMD dist/bundle/main.js
    expect(docker).toContain("/repo/apps/${APP_NAME}/dist/selected-runtime-root /app");
    expect(docker).toContain("WORKDIR /app/apps/${APP_NAME}");
    expect(docker).toContain('CMD ["node", "dist/bundle/main.js"]');
    // and the build-id step runs after the variant symlink exists and before the install
    expect(docker.indexOf("write-build-id.mjs")).toBeGreaterThan(docker.indexOf("ln -s"));
  });
});

describe("dedupSaltId", () => {
  it("is the first 8 hex of sha256(salt) and never contains the salt", () => {
    const id = dedupSaltId("super-secret-salt");
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(id).not.toContain("super");
    expect(dedupSaltId("")).toBe("e3b0c442");
  });
});
