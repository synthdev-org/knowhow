// Serves packages/admin's Vite build output (docs/adr/0005-admin-webapp-
// package.md: the admin self-service SPA ships inside this single
// deployable, mounted as its own dedicated server here — same
// one-server-per-concern pattern bootstrap/marketing-server.ts already
// establishes for packages/marketing, and mcp-server/'s and wiki/'s own
// createXServer(deps, options) factories use elsewhere in this repo: a plain
// node:http createServer(...), returned for the caller to .listen(port) on,
// never mounted as a sub-route on a shared app).
//
// Mirrors bootstrap/marketing-server.ts's shape line for line — fail-fast on
// a missing staticDir, the same dot-segment/decode/within-root traversal
// defense, streamed responses guarded by an on("error") listener, immutable
// cache headers for content-hashed build output (Vite's `assets/` directory
// here, instead of Next's `_next/static/`). The ONE deliberate difference
// (docs/plans/plan-management-plane.md WP10): packages/admin is a
// client-rendered single-page app, not a statically-exported multi-page
// site, so an unmatched EXTENSIONLESS path is treated as a client-side route
// rather than a miss — it serves `index.html` with `200` (SPA fallback) so
// the SPA's own router (a plain `location.pathname` switch, no router
// library — see packages/admin's own routing) can take over, instead of
// Next's `<path>.html`/`<path>/index.html` multi-page fallback logic and
// `404.html` special-casing, neither of which apply to a single-document
// SPA build.
//
// Like marketing-server.ts, this lives directly in apps/server rather than
// its own package: packages/admin has no backend/NodeNext-compatible code
// to import at all (docs/adr/0005's isolation, same as docs/adr/0003's for
// packages/ui). This module only ever reads packages/admin's pre-built
// static files off disk at runtime; it never depends on its source or
// toolchain.
import { createReadStream, existsSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { extname, join, resolve, sep } from "node:path";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

// Vite's content-hashed, immutable build output lives under `assets/`
// (instead of Next's `_next/static/`) — cacheable forever. Everything else
// (the HTML document, whether an exact match or the SPA fallback) should be
// revalidated on every request so deploys show up immediately.
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const NO_CACHE_CACHE_CONTROL = "no-cache";

export interface AdminServerOptions {
  /** Directory containing packages/admin's `vite build` output — see
   * config/admin.config.ts. */
  staticDir: string;
}

/** Resolves a request path to an EXACT file under `staticDir`, rejecting any
 * path that would escape it — and any path containing a ".." segment at
 * all, even one that stays inside `staticDir` (defense in depth, same
 * reasoning as marketing-server.ts's own `resolveStaticFile`: a
 * content-hashed Vite build never contains ".." segments, but a request
 * path could, and a dot-segment path that still resolves inside the root
 * would make the raw request string lie about which file is actually
 * served; see isImmutableAsset). Unlike marketing-server.ts's
 * `resolveStaticFile`, this performs NO extension-guessing fallback
 * (`<path>.html`/`<path>/index.html`) — a Vite SPA build has no per-route
 * files to guess at; the caller (`handleRequest`) applies the SPA fallback
 * itself for extensionless misses.
 *
 * `decodeURIComponent` throws a `URIError` on a malformed percent-encoded
 * path (e.g. "/%" or "/%zz") — deliberately left uncaught here, same as
 * marketing-server.ts's own `resolveStaticFile`, so the caller can answer
 * 400 (bad request) rather than 404 (not found).
 *
 * `packages/admin/vite.config.ts` builds with `base: "/admin/"` (this
 * module's header comment), so every asset reference baked into the built
 * `index.html`/JS is `/admin/assets/...`, not `/assets/...` — the fronting
 * reverse proxy (docs/plans/plan-management-plane.md D1) forwards the
 * request URI as-is, prefix included. A leading `/admin` (or `/admin/...`)
 * segment is therefore stripped here before resolving against `staticDir`,
 * which IS the app's root, not a directory literally named `admin`. An
 * unprefixed path (direct/local access, or the historical shape this
 * module's own tests exercise) still resolves unchanged — this module has
 * no other route that could collide with a leading `admin` segment. */
export async function resolveAdminStaticFile(staticDir: string, urlPath: string): Promise<string | undefined> {
  const root = resolve(staticDir);
  let decodedPath = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  if (decodedPath === "/admin") {
    decodedPath = "/";
  } else if (decodedPath.startsWith("/admin/")) {
    decodedPath = decodedPath.slice("/admin".length);
  }
  const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");

  // Reject dot-segment paths outright instead of resolving them — the
  // withinRoot check below already blocks every escape, so this isn't the
  // traversal guard itself, it keeps the request path honest about which
  // file it names. Nothing in a Vite build is ever addressed with "..".
  if (relativePath.split("/").includes("..")) {
    return undefined;
  }

  const candidate = resolve(root, relativePath);
  const withinRoot = candidate === root || candidate.startsWith(root + sep);
  if (!withinRoot) {
    return undefined;
  }

  try {
    const stats = await stat(candidate);
    if (stats.isFile()) {
      return candidate;
    }
  } catch {
    // ENOENT (or any other stat failure) — no exact file at this path; the
    // caller decides whether that's a genuine 404 or an SPA-route fallback.
  }
  return undefined;
}

/** True when a file resolved by resolveAdminStaticFile lives under
 * staticDir's `assets/` build-output directory. The immutable-cache
 * decision must be made from the RESOLVED file's location, never the raw
 * request string — same reasoning as marketing-server.ts's own
 * `isImmutableAsset`. */
export function isImmutableAsset(staticDir: string, file: string): boolean {
  return file.startsWith(join(resolve(staticDir), "assets") + sep);
}

async function handleRequest(
  staticDir: string,
  indexFile: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const requestPath = req.url ?? "/";

  let file: string | undefined;
  try {
    file = await resolveAdminStaticFile(staticDir, requestPath);
  } catch (error) {
    if (error instanceof URIError) {
      // Malformed percent-encoding (e.g. `GET /%`) — a client error, not a
      // missing file and not a reason to crash this shared process (which
      // also runs mcp-server, wiki, marketing, and accounts).
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Bad request");
      return;
    }
    // Any other unexpected failure (e.g. a permissions error from stat):
    // still must not crash the shared process or leave the request hanging.
    res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end("Internal server error");
    return;
  }

  // SPA fallback — the one deliberate difference from marketing-server.ts
  // (see this file's header comment): an unmatched EXTENSIONLESS path is a
  // client-side route (e.g. "/admin/members"), not a miss — served as
  // index.html with 200 so the SPA's own router can take over. An unmatched
  // path WITH an extension (a broken/renamed asset reference) stays a
  // genuine 404 — falling back to index.html there would silently mask
  // build/deploy drift as a working page.
  if (file === undefined) {
    const pathname = requestPath.split("?")[0] ?? "/";
    if (extname(pathname) === "") {
      file = indexFile;
    }
  }

  if (file === undefined) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  const contentType = CONTENT_TYPES[extname(file)] ?? "application/octet-stream";
  const cacheControl = isImmutableAsset(staticDir, file) ? IMMUTABLE_CACHE_CONTROL : NO_CACHE_CACHE_CONTROL;
  res.writeHead(200, { "content-type": contentType, "cache-control": cacheControl });

  const stream = createReadStream(file);
  // The file can vanish or become unreadable between resolveAdminStaticFile's
  // stat() and the stream's async open() — a deploy swapping the build
  // output, EACCES, EIO. By then handleRequest's promise has already
  // resolved, so createAdminServer's .catch can't see it; without a
  // listener the stream's 'error' event is an uncaught exception that kills
  // this shared process (mcp-server, wiki, marketing, and accounts
  // included). This handler must itself never throw.
  stream.on("error", (error) => {
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Internal server error");
    } else {
      // Headers (and possibly part of the body) are already on the wire —
      // a clean 500 is impossible; destroy the socket so the client sees a
      // truncated response rather than a complete-looking one.
      res.destroy();
    }
    // eslint-disable-next-line no-console
    console.error("admin-server: static file stream error", error);
  });
  stream.pipe(res);
}

export function createAdminServer(options: AdminServerOptions): { server: Server; close: () => Promise<void> } {
  const staticDir = resolve(options.staticDir);

  // Fail fast at startup rather than silently 404ing (or SPA-fallback-500ing)
  // every request forever: config/admin.config.ts's DEFAULT_STATIC_DIR is a
  // hard-coded relative offset from its own file location, with nothing else
  // validating it resolves to a real directory.
  if (!existsSync(staticDir) || !statSync(staticDir).isDirectory()) {
    throw new Error(`admin static directory not found at ${staticDir} — did you run \`pnpm --filter @knowhow/admin run build\`?`);
  }

  // Resolved ONCE at startup, mirroring marketing-server.ts's own
  // resolve-404.html-once discipline — the SPA fallback needs a real
  // index.html to serve, and re-statting it on every single fallback
  // request would be wasted work against an immutable-for-the-life-of-the-
  // process build output (a deploy replaces the whole directory and
  // restarts).
  const indexFile = join(staticDir, "index.html");
  if (!statSync(indexFile, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`admin static directory at ${staticDir} has no index.html — did you run \`pnpm --filter @knowhow/admin run build\`?`);
  }

  const httpServer = createServer((req, res) => {
    handleRequest(staticDir, indexFile, req, res).catch((error: unknown) => {
      // handleRequest already catches the errors it knows how to turn into
      // a response (URIError -> 400, anything else -> 500). This is a
      // last-resort guard against an unhandled rejection if writing that
      // response itself throws (e.g. the socket was already closed) — never
      // let it crash the shared process.
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("Internal server error");
      }
      // eslint-disable-next-line no-console
      console.error("admin-server: unhandled request error", error);
    });
  });

  return {
    server: httpServer,
    close: () =>
      new Promise((resolveClose, rejectClose) => {
        httpServer.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}
