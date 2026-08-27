// Unit coverage for resolveAdminStaticFile's path-resolution logic and
// createAdminServer's request handling, mirroring marketing-server.test.ts's
// own structure and rationale (docs/rules/rule-testing.md rule 1) — direct,
// async assertions on the pure path-resolution behavior plus a no-socket
// exercise of the request listener itself. Exercises the traversal defense
// with a literal ".." segment, which an HTTP client would normalize away
// before a request ever reached the server — calling the function directly
// is the only reliable way to prove this specific defense-in-depth check
// does something.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createAdminServer, isImmutableAsset, resolveAdminStaticFile } from "../bootstrap/admin-server.js";

let staticDir: string;
let outsideDir: string;

beforeEach(() => {
  staticDir = mkdtempSync(join(tmpdir(), "admin-static-"));
  outsideDir = mkdtempSync(join(tmpdir(), "admin-outside-"));
  writeFileSync(join(staticDir, "index.html"), "shell");
  mkdirSync(join(staticDir, "assets"));
  writeFileSync(join(staticDir, "assets", "app-abc123.js"), "console.log(1)");
  writeFileSync(join(outsideDir, "secret.txt"), "should never resolve");
});

afterEach(() => {
  rmSync(staticDir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

describe("resolveAdminStaticFile", () => {
  it("resolves the root path to index.html", async () => {
    expect(await resolveAdminStaticFile(staticDir, "/")).toBe(join(staticDir, "index.html"));
  });

  it("resolves an exact asset path", async () => {
    expect(await resolveAdminStaticFile(staticDir, "/assets/app-abc123.js")).toBe(join(staticDir, "assets", "app-abc123.js"));
  });

  it("strips the /admin base path vite.config.ts builds asset references with", async () => {
    expect(await resolveAdminStaticFile(staticDir, "/admin/assets/app-abc123.js")).toBe(
      join(staticDir, "assets", "app-abc123.js"),
    );
  });

  it("resolves /admin (no trailing slash) to index.html", async () => {
    expect(await resolveAdminStaticFile(staticDir, "/admin")).toBe(join(staticDir, "index.html"));
  });

  it("resolves /admin/ to index.html", async () => {
    expect(await resolveAdminStaticFile(staticDir, "/admin/")).toBe(join(staticDir, "index.html"));
  });

  it("returns undefined for a path that doesn't resolve to any file", async () => {
    expect(await resolveAdminStaticFile(staticDir, "/assets/does-not-exist.js")).toBeUndefined();
  });

  it("does NOT fall back to '<path>.html' or '<path>/index.html' — unlike marketing's static export, a Vite SPA build has no per-route files to guess at", async () => {
    expect(await resolveAdminStaticFile(staticDir, "/members")).toBeUndefined();
  });

  it("refuses to resolve a literal '..' segment outside staticDir, even when a matching file exists there", async () => {
    const traversal = `/../${outsideDir.split("/").pop()}/secret.txt`;

    expect(await resolveAdminStaticFile(staticDir, traversal)).toBeUndefined();
  });

  it("refuses to resolve a '..' segment even when it stays inside staticDir", async () => {
    writeFileSync(join(staticDir, "assets", "inner.js"), "x");

    expect(await resolveAdminStaticFile(staticDir, "/assets/../assets/inner.js")).toBeUndefined();
  });

  it("refuses to resolve percent-encoded '..' segments", async () => {
    expect(await resolveAdminStaticFile(staticDir, "/assets/%2e%2e/%2e%2e/index.html")).toBeUndefined();
  });

  it("throws a URIError (not a silent undefined) for a malformed percent-encoded path", async () => {
    await expect(resolveAdminStaticFile(staticDir, "/%")).rejects.toThrow(URIError);
  });
});

describe("isImmutableAsset", () => {
  it("treats a resolved file under staticDir's assets/ as immutable", () => {
    expect(isImmutableAsset(staticDir, join(staticDir, "assets", "app-abc123.js"))).toBe(true);
  });

  it("does not treat a resolved file outside assets/ as immutable", () => {
    expect(isImmutableAsset(staticDir, join(staticDir, "index.html"))).toBe(false);
  });

  it("does not treat a lookalike assets/ nested under another directory as immutable", () => {
    expect(isImmutableAsset(staticDir, join(staticDir, "nested", "assets", "app.js"))).toBe(false);
  });
});

describe("createAdminServer", () => {
  it("throws a clear, actionable error when staticDir does not exist", () => {
    const missingDir = join(staticDir, "does-not-exist-nested");

    expect(() => createAdminServer({ staticDir: missingDir })).toThrow(/admin static directory not found/);
  });

  it("throws a clear, actionable error when staticDir has no index.html", () => {
    const noIndexDir = mkdtempSync(join(tmpdir(), "admin-no-index-"));
    try {
      expect(() => createAdminServer({ staticDir: noIndexDir })).toThrow(/has no index\.html/);
    } finally {
      rmSync(noIndexDir, { recursive: true, force: true });
    }
  });
});

// Unit-level exercise of the request handler itself — the server's request
// listener invoked directly with a fake req/res pair, no TCP socket ever
// bound (rule-testing rule 4: node:http IS the port/SDK boundary here).
class FakeResponse extends Writable {
  status: number | undefined;
  headers: Record<string, string> | undefined;
  body = "";
  headersSent = false;

  writeHead(status: number, headers?: Record<string, string>): this {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.body += chunk.toString();
    callback();
  }
}

async function dispatch(server: ReturnType<typeof createAdminServer>["server"], url: string): Promise<FakeResponse> {
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  listener({ url } as IncomingMessage, res as unknown as ServerResponse);
  await finished;
  return res;
}

describe("createAdminServer request handling (no socket)", () => {
  it("serves index.html for the root path", async () => {
    const { server } = createAdminServer({ staticDir });

    const res = await dispatch(server, "/");

    expect(res.status).toBe(200);
    expect(res.body).toBe("shell");
    expect(res.headers?.["cache-control"]).toBe("no-cache");
  });

  it("serves a hashed asset with immutable cache headers", async () => {
    const { server } = createAdminServer({ staticDir });

    const res = await dispatch(server, "/assets/app-abc123.js");

    expect(res.status).toBe(200);
    expect(res.body).toBe("console.log(1)");
    expect(res.headers?.["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(res.headers?.["content-type"]).toContain("text/javascript");
  });

  it("serves a hashed asset requested with the /admin prefix the real built index.html uses", async () => {
    const { server } = createAdminServer({ staticDir });

    const res = await dispatch(server, "/admin/assets/app-abc123.js");

    expect(res.status).toBe(200);
    expect(res.body).toBe("console.log(1)");
    expect(res.headers?.["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  it("SPA-falls-back to index.html with 200 for an unknown extensionless path", async () => {
    const { server } = createAdminServer({ staticDir });

    const res = await dispatch(server, "/members");

    expect(res.status).toBe(200);
    expect(res.body).toBe("shell");
    expect(res.headers?.["cache-control"]).toBe("no-cache");
  });

  it("SPA-falls-back to index.html with 200 for a nested unknown extensionless path", async () => {
    const { server } = createAdminServer({ staticDir });

    const res = await dispatch(server, "/admin/members");

    expect(res.status).toBe(200);
    expect(res.body).toBe("shell");
  });

  it("answers a genuine 404 (never the SPA fallback) for an unknown EXTENSIONED path — a broken asset reference must not look like a working page", async () => {
    const { server } = createAdminServer({ staticDir });

    const res = await dispatch(server, "/assets/does-not-exist.js");

    expect(res.status).toBe(404);
    expect(res.body).toBe("Not found");
  });

  it("answers 400 for a malformed percent-encoded path", async () => {
    const { server } = createAdminServer({ staticDir });

    const res = await dispatch(server, "/%");

    expect(res.status).toBe(400);
  });

  it("never leaks a traversed file outside staticDir — falls back to the SPA shell instead", async () => {
    const { server } = createAdminServer({ staticDir });
    const traversal = `/../${outsideDir.split("/").pop()}/secret.txt`;

    const res = await dispatch(server, traversal);

    // The traversal target itself is never served (resolveAdminStaticFile
    // rejects it) — since the request path here happens to have an
    // extension (.txt), it is a genuine 404, not the extensionless SPA
    // fallback.
    expect(res.status).toBe(404);
    expect(res.body).not.toContain("should never resolve");
  });
});
