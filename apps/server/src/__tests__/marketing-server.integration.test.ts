// The ONE integration test the marketing static-file server owns
// (rule-testing rule 7 — "one per adapter... against a real dependency"):
// proves the real node:http server + real filesystem reads over a real TCP
// socket — index resolution, nested-asset content-type, the ".html"
// fallback Next's static export relies on for non-root routes, path-
// traversal rejection, and the 404 fallback. docs/adr/0002.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMarketingServer } from "../bootstrap/marketing-server.js";

let staticDir: string;
let server: ReturnType<typeof createMarketingServer>["server"];
let close: () => Promise<void>;
let baseUrl: string;

beforeEach(async () => {
  staticDir = mkdtempSync(join(tmpdir(), "marketing-static-"));
  writeFileSync(join(staticDir, "index.html"), "<html>home</html>");
  writeFileSync(join(staticDir, "404.html"), "<html>not found</html>");
  writeFileSync(join(staticDir, "styles.css"), "body { color: red; }");
  writeFileSync(join(staticDir, "skill.md"), "# skill");

  ({ server, close } = createMarketingServer({ staticDir }));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await close();
  rmSync(staticDir, { recursive: true, force: true });
});

/** `fetch` (WHATWG URL) normalizes dot segments away client-side, so a
 * traversal-shaped request path never reaches the server through it.
 * node:http's client sends the path verbatim — the only way to prove
 * server-side handling of such a request over a real socket. */
function rawGet(path: string): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("createMarketingServer", () => {
  it("serves index.html at the root path", async () => {
    const res = await fetch(`${baseUrl}/`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toBe("<html>home</html>");
  });

  it("serves a markdown file as text/markdown", async () => {
    const res = await fetch(`${baseUrl}/skill.md`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
  });

  it("serves a nested static asset with the correct content-type", async () => {
    const res = await fetch(`${baseUrl}/styles.css`);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/css");
    expect(await res.text()).toBe("body { color: red; }");
  });

  it("falls back to '<path>.html' for a bare route, matching Next's static-export convention", async () => {
    writeFileSync(join(staticDir, "about.html"), "<html>about</html>");

    const res = await fetch(`${baseUrl}/about`);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<html>about</html>");
  });

  it("returns the static export's own 404.html, with a 404 status, for an unknown path", async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);

    expect(res.status).toBe(404);
    expect(await res.text()).toBe("<html>not found</html>");
  });

  it("returns a plain-text 404 when the static export has no 404.html of its own", async () => {
    // 404.html is resolved ONCE at server startup (the build output is
    // immutable for the process's lifetime), so "no 404.html" must hold
    // when the server is created — recreate it against a dir without one.
    await close();
    rmSync(join(staticDir, "404.html"));
    ({ server, close } = createMarketingServer({ staticDir }));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;

    const res = await fetch(`${baseUrl}/does-not-exist`);

    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("text/plain");
  });

  it("returns 400 for a malformed percent-encoded path instead of crashing the server", async () => {
    const res = await fetch(`${baseUrl}/%`);

    expect(res.status).toBe(400);

    // The server must still be alive and serving requests afterward — a
    // process-crash DoS would take the whole shared process (mcp-server and
    // wiki included, see docs/adr/0002) down with it.
    const followUp = await fetch(`${baseUrl}/`);
    expect(followUp.status).toBe(200);
  });

  it("serves Next's content-hashed _next/static/ assets with a long-lived immutable cache header", async () => {
    mkdirSync(join(staticDir, "_next", "static", "chunks"), { recursive: true });
    writeFileSync(join(staticDir, "_next", "static", "chunks", "app.js"), "console.log('hi')");

    const res = await fetch(`${baseUrl}/_next/static/chunks/app.js`);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  it("serves HTML documents with a no-cache header so deploys show up immediately", async () => {
    const res = await fetch(`${baseUrl}/`);

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  it("never marks a traversal-shaped /_next/static/ request as immutable (cache poisoning)", async () => {
    // Raw path mentions /_next/static/ but path-normalizes to mutable
    // /index.html — before the fix this served index.html with
    // `public, max-age=31536000, immutable`, pinning stale HTML in caches
    // for a year. Dot-segment paths are now rejected outright (404), and
    // the cache decision is made from the resolved file, not the raw path.
    const res = await rawGet("/_next/static/../../index.html");

    expect(res.status).toBe(404);
    expect(res.headers["cache-control"]).toBe("no-cache");
    expect(res.body).not.toBe("<html>home</html>");
  });

  // stat() needs no read permission, so chmod 000 deterministically
  // reproduces "resolveStaticFile found it, but the read stream's async
  // open fails" — the same class of failure as a deploy replacing files
  // between stat and open. Meaningless when running as root (root reads
  // anything), hence the skip.
  it.skipIf(process.getuid?.() === 0)(
    "stays alive when a resolved file fails to open for reading (stream error)",
    async () => {
      writeFileSync(join(staticDir, "unreadable.txt"), "soon unreadable");
      chmodSync(join(staticDir, "unreadable.txt"), 0o000);

      // The response is aborted (destroyed socket or truncated body) —
      // either way the request fails rather than looking complete.
      await expect(fetch(`${baseUrl}/unreadable.txt`).then((res) => res.text())).rejects.toThrow();

      // The whole point: an unhandled stream 'error' would have crashed
      // the shared process (mcp-server and wiki included, docs/adr/0002).
      // It must still be serving.
      const followUp = await fetch(`${baseUrl}/`);
      expect(followUp.status).toBe(200);
    },
  );
});
