// Unit coverage for resolveStaticFile's path-resolution logic in isolation
// (docs/rules/rule-testing.md rule 1) — direct, async assertions on the
// pure path-resolution behavior, complementing
// marketing-server.integration.test.ts's real-socket coverage of the HTTP
// server itself. Exercises the traversal defense with a literal ".."
// segment, which an HTTP client would normalize away before a request ever
// reached the server — calling the function directly is the only reliable
// way to prove this specific defense-in-depth check does something.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createMarketingServer,
  isImmutableAsset,
  resolveStaticFile,
  trailingSlashRedirectTarget,
} from "../bootstrap/marketing-server.js";

let staticDir: string;
let outsideDir: string;

beforeEach(() => {
  staticDir = mkdtempSync(join(tmpdir(), "marketing-static-"));
  outsideDir = mkdtempSync(join(tmpdir(), "marketing-outside-"));
  writeFileSync(join(staticDir, "index.html"), "home");
  writeFileSync(join(staticDir, "about.html"), "about");
  writeFileSync(join(outsideDir, "secret.txt"), "should never resolve");
});

afterEach(() => {
  rmSync(staticDir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

describe("resolveStaticFile", () => {
  it("resolves the root path to index.html", async () => {
    expect(await resolveStaticFile(staticDir, "/")).toBe(join(staticDir, "index.html"));
  });

  it("falls back to '<path>.html' when the bare path doesn't exist as a file", async () => {
    expect(await resolveStaticFile(staticDir, "/about")).toBe(join(staticDir, "about.html"));
  });

  it("returns undefined for a path that doesn't resolve to any file", async () => {
    expect(await resolveStaticFile(staticDir, "/does-not-exist")).toBeUndefined();
  });

  it("refuses to resolve a literal '..' segment outside staticDir, even when a matching file exists there", async () => {
    const traversal = `/../${outsideDir.split("/").pop()}/secret.txt`;

    expect(await resolveStaticFile(staticDir, traversal)).toBeUndefined();
  });

  it("refuses to resolve a '..' segment even when it stays inside staticDir", async () => {
    // "/_next/static/../../index.html" path-normalizes to "/index.html" —
    // inside the root, so the withinRoot escape check alone would let it
    // through, serving mutable HTML under a raw path that claims to be
    // immutable /_next/static/ build output. Dot segments are rejected
    // outright: nothing in a Next static export is addressed with "..".
    expect(await resolveStaticFile(staticDir, "/_next/static/../../index.html")).toBeUndefined();
  });

  it("refuses to resolve percent-encoded '..' segments", async () => {
    // "%2e%2e" decodes to ".." — same rejection must apply after decoding.
    expect(await resolveStaticFile(staticDir, "/_next/static/%2e%2e/%2e%2e/index.html")).toBeUndefined();
  });

  it("throws a URIError (not a silent undefined) for a malformed percent-encoded path", async () => {
    // The request handler in createMarketingServer relies on this throwing
    // distinctly from a plain "not found" so it can answer 400 instead of
    // 404 or crashing the shared process — see marketing-server.integration
    // .test.ts for the end-to-end proof of that 400 response.
    await expect(resolveStaticFile(staticDir, "/%")).rejects.toThrow(URIError);
  });

  it("does not fall back to '<path>.html' for an extensioned path — foo.png.html must never answer /foo.png", async () => {
    // A miss on an asset path is a miss: Next never emits "<asset>.html"
    // routes, so resolving one here would serve an HTML document under an
    // image path (and cost a pointless disk stat on every asset miss).
    writeFileSync(join(staticDir, "foo.png.html"), "not an image");

    expect(await resolveStaticFile(staticDir, "/foo.png")).toBeUndefined();
  });

  it("falls back to '<path>/index.html' for a bare route (trailingSlash: true export layout)", async () => {
    mkdirSync(join(staticDir, "pricing"));
    writeFileSync(join(staticDir, "pricing", "index.html"), "pricing");

    expect(await resolveStaticFile(staticDir, "/pricing")).toBe(join(staticDir, "pricing", "index.html"));
  });

  it("prefers '<path>.html' over '<path>/index.html' when both exist", async () => {
    mkdirSync(join(staticDir, "about"));
    writeFileSync(join(staticDir, "about", "index.html"), "nested about");

    expect(await resolveStaticFile(staticDir, "/about")).toBe(join(staticDir, "about.html"));
  });
});

describe("trailingSlashRedirectTarget", () => {
  it("redirects a trailing-slash route to its trimmed path", () => {
    expect(trailingSlashRedirectTarget("/pricing/")).toBe("/pricing");
  });

  it("never redirects the root path — its trailing slash IS the route", () => {
    expect(trailingSlashRedirectTarget("/")).toBeUndefined();
  });

  it("does not redirect a path without a trailing slash", () => {
    expect(trailingSlashRedirectTarget("/pricing")).toBeUndefined();
  });

  it("preserves the query string on redirect", () => {
    expect(trailingSlashRedirectTarget("/pricing/?utm_source=x&b=1")).toBe("/pricing?utm_source=x&b=1");
  });

  it("collapses repeated trailing slashes in one hop", () => {
    expect(trailingSlashRedirectTarget("/pricing///")).toBe("/pricing");
  });

  it("redirects an all-slash path to the root instead of an empty Location", () => {
    expect(trailingSlashRedirectTarget("//")).toBe("/");
  });

  it("never emits a protocol-relative Location for a '//host/' path — that would be an open redirect", () => {
    // "//evil.com" in a Location header is resolved by browsers as
    // https://evil.com — off the trusted marketing origin entirely.
    expect(trailingSlashRedirectTarget("//evil.com/")).toBeUndefined();
  });

  it("never emits an off-origin Location for a path with three or more leading slashes", () => {
    expect(trailingSlashRedirectTarget("///evil.com/")).toBeUndefined();
  });

  it("never emits an off-origin Location for a '/\\host/' path — browsers normalize '\\' to '/'", () => {
    expect(trailingSlashRedirectTarget("/\\evil.com/")).toBeUndefined();
  });

  it("never redirects an absolute-form request target to its own scheme/host", () => {
    // Absolute-form request lines ("GET http://evil.com/ HTTP/1.1") are
    // legal HTTP and arrive verbatim in req.url — echoing one back as a
    // Location would redirect off-origin.
    expect(trailingSlashRedirectTarget("http://evil.com/")).toBeUndefined();
  });

  it("still redirects a normal nested trailing-slash path unaffected by the same-origin guard", () => {
    expect(trailingSlashRedirectTarget("/docs/getting-started/")).toBe("/docs/getting-started");
  });
});

describe("isImmutableAsset", () => {
  it("treats a resolved file under staticDir's _next/static/ as immutable", () => {
    expect(isImmutableAsset(staticDir, join(staticDir, "_next", "static", "chunks", "app.js"))).toBe(true);
  });

  it("does not treat a resolved file outside _next/static/ as immutable", () => {
    expect(isImmutableAsset(staticDir, join(staticDir, "index.html"))).toBe(false);
  });

  it("does not treat a lookalike _next/static/ nested under another directory as immutable", () => {
    // The raw-request-string check this replaces (`includes("/_next/static/")`)
    // would have matched this path; only the real content-hashed build
    // output directory at the root may be cached forever.
    expect(isImmutableAsset(staticDir, join(staticDir, "docs", "_next", "static", "app.js"))).toBe(false);
  });
});

describe("createMarketingServer", () => {
  it("throws a clear, actionable error when staticDir does not exist", () => {
    const missingDir = join(staticDir, "does-not-exist-nested");

    expect(() => createMarketingServer({ staticDir: missingDir })).toThrow(/marketing static directory not found/);
  });
});

// Unit-level exercise of the request handler itself — the server's request
// listener invoked directly with a fake req/res pair, no TCP socket ever
// bound (rule-testing rule 4: node:http IS the port/SDK boundary here; the
// real-socket path is marketing-server.integration.test.ts's job).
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

async function dispatch(
  server: ReturnType<typeof createMarketingServer>["server"],
  url: string,
): Promise<FakeResponse> {
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  listener({ url } as IncomingMessage, res as unknown as ServerResponse);
  await finished;
  return res;
}

describe("createMarketingServer request handling (no socket)", () => {
  it("answers a trailing-slash route with a 308 to the trimmed path", async () => {
    const { server } = createMarketingServer({ staticDir });

    const res = await dispatch(server, "/pricing/");

    expect(res.status).toBe(308);
    expect(res.headers?.location).toBe("/pricing");
  });

  it("preserves the query string in the 308 Location", async () => {
    const { server } = createMarketingServer({ staticDir });

    const res = await dispatch(server, "/pricing/?utm_source=x");

    expect(res.status).toBe(308);
    expect(res.headers?.location).toBe("/pricing?utm_source=x");
  });

  it("answers a '//host/' request with a 404, never a 308 off-origin", async () => {
    // End-to-end proof the open-redirect hole is closed at the handler:
    // no 308, no Location header at all — the request falls through to
    // static-file resolution and misses.
    const { server } = createMarketingServer({ staticDir });

    const res = await dispatch(server, "//evil.com/");

    expect(res.status).toBe(404);
    expect(res.headers?.location).toBeUndefined();
  });

  it("still serves index.html for the root path — '/' is never redirected", async () => {
    const { server } = createMarketingServer({ staticDir });

    const res = await dispatch(server, "/");

    expect(res.status).toBe(200);
    expect(res.body).toBe("home");
  });

  it("serves the export's 404.html for a miss", async () => {
    writeFileSync(join(staticDir, "404.html"), "custom not found");
    const { server } = createMarketingServer({ staticDir });

    const res = await dispatch(server, "/does-not-exist");

    expect(res.status).toBe(404);
    expect(res.body).toBe("custom not found");
  });

  it("resolves 404.html once at startup — one appearing on disk later is not picked up", async () => {
    // Pins the resolve-once semantics: the build output is immutable for
    // the lifetime of the process (a deploy replaces the directory and
    // restarts), so misses reuse the startup resolution instead of
    // re-statting 404.html from disk on every request.
    const { server } = createMarketingServer({ staticDir });
    writeFileSync(join(staticDir, "404.html"), "late arrival");

    const res = await dispatch(server, "/does-not-exist");

    expect(res.status).toBe(404);
    expect(res.headers?.["content-type"]).toContain("text/plain");
    expect(res.body).toBe("Not found");
  });
});
