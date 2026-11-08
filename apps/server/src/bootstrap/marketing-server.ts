// Serves packages/marketing's static export output
// (docs/adr/0002-marketing-site-separate-from-wiki.md: the marketing site
// ships inside this single deployable, mounted as its own dedicated server
// here — same pattern mcp-server/'s and wiki/'s own createXServer(deps,
// options) factories use: a plain node:http createServer(...), returned for
// the caller to .listen(port) on, never mounted as a sub-route on a shared
// app).
//
// Unlike those, this lives directly in apps/server rather than its own
// package: packages/marketing has no backend/NodeNext-compatible code to
// import at all (docs/adr/0003's isolation — JSX/DOM, excluded from this
// deployable's TypeScript build). This module only ever reads
// packages/marketing's pre-built static files off disk at runtime; it never
// depends on its source or toolchain.
import { createReadStream, existsSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { extname, join, resolve, sep } from "node:path";

import { stripTrailingSlashes } from "@knowhow/text-utils";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

// Next's static-export convention: content-hashed, immutable build output
// under /_next/static/ can be cached forever; everything else (HTML
// documents, and anything not on that path) should be revalidated on every
// request so deploys show up immediately.
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const NO_CACHE_CACHE_CONTROL = "no-cache";

export interface MarketingServerOptions {
  /** Directory containing packages/marketing's `next build` (`output:
   * "export"`) static output — see config/marketing.config.ts. */
  staticDir: string;
}

/** Resolves a request path to a file under `staticDir`, rejecting any path
 * that would escape it — and any path containing a ".." segment at all,
 * even one that stays inside `staticDir` (defense in depth — Next's own
 * export output never contains ".." segments, but a request path could,
 * and a dot-segment path that still resolves inside the root would make
 * the raw request string lie about which file is actually served; see
 * isImmutableAsset). For a bare route (no file extension), falls back to
 * "<path>.html" (Next's static-export convention for non-root pages with
 * `trailingSlash: false`, matching how Next itself resolves these on its
 * own server) and then "<path>/index.html" (the `trailingSlash: true`
 * layout, should the export ever be built that way). Extensioned paths
 * (e.g. "/foo.png") get no fallbacks — "foo.png.html" is not a route
 * Next ever emits, so a miss is a miss without an extra disk stat.
 *
 * `decodeURIComponent` throws a `URIError` on a malformed percent-encoded
 * path (e.g. "/%" or "/%zz"). That is deliberately left uncaught here rather
 * than swallowed into a `undefined` return — a malformed request is a 400
 * (bad request), not a 404 (not found), and only the caller knows how to
 * tell those apart in its response. See createMarketingServer's request
 * handler for where it's caught. */
export async function resolveStaticFile(staticDir: string, urlPath: string): Promise<string | undefined> {
  const root = resolve(staticDir);
  const decodedPath = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");

  // Reject dot-segment paths outright instead of resolving them. The
  // withinRoot check below already blocks every escape, so this isn't the
  // traversal guard itself — it keeps the request path honest about which
  // file it names (e.g. "/_next/static/../../index.html" resolves inside
  // the root, to index.html, while the raw path claims immutable build
  // output). Nothing in a Next static export is ever addressed with "..".
  if (relativePath.split("/").includes("..")) {
    return undefined;
  }

  const candidates = [resolve(root, relativePath)];
  if (extname(relativePath) === "") {
    candidates.push(resolve(root, `${relativePath}.html`), resolve(root, relativePath, "index.html"));
  }

  for (const candidate of candidates) {
    const withinRoot = candidate === root || candidate.startsWith(root + sep);
    if (!withinRoot) {
      continue;
    }
    try {
      const stats = await stat(candidate);
      if (stats.isFile()) {
        return candidate;
      }
    } catch {
      // ENOENT (or any other stat failure) — this candidate doesn't
      // resolve to a file; fall through and try the next one.
    }
  }
  return undefined;
}

/** Computes the 308 redirect target for a trailing-slash request path, or
 * undefined when no redirect applies. A `trailingSlash: false` Next static
 * export emits "pricing.html", never a "pricing/" entry — so without this,
 * every "/pricing/" request would 404. Next's own server answers these with
 * a 308 to the trimmed path (method-preserving, unlike 301); we do the
 * same, keeping the query string intact. The root path "/" is never
 * redirected — it's the one path whose trailing slash IS the route.
 *
 * The Location this computes goes back to the client verbatim, so — unlike
 * resolveStaticFile, whose withinRoot check protects the filesystem — the
 * target itself must provably be a same-origin absolute path. A raw
 * request path of "//evil.com/" would otherwise trim to "//evil.com",
 * which browsers resolve as protocol-relative https://evil.com — an open
 * redirect off the trusted marketing domain. Same for "/\evil.com"
 * (browsers normalize "\" to "/") and absolute-form request targets
 * ("http://evil.com/", legal HTTP that node:http passes through in
 * req.url). Anything whose trimmed form isn't exactly one leading "/"
 * followed by a non-delimiter gets no redirect at all and falls through
 * to resolveStaticFile's normal (404) handling. */
/** Strips every trailing "/" from `input` (e.g. "/pricing///" -> "/pricing").
 * Equivalent to `input.replace(/\/+$/, "")`, but a plain backward scan
 * instead of a regex — SonarQube typescript:S8786 flags `/\/+$/` as having
 * super-linear worst-case backtracking; this has none, by construction, and
 * is O(n) regardless of input. */
export function trailingSlashRedirectTarget(requestUrl: string): string | undefined {
  const queryIndex = requestUrl.indexOf("?");
  const path = queryIndex === -1 ? requestUrl : requestUrl.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : requestUrl.slice(queryIndex);
  if (path === "/" || !path.endsWith("/")) {
    return undefined;
  }
  const trimmed = stripTrailingSlashes(path);
  const target = trimmed === "" ? "/" : trimmed;
  // Same-origin guard: exactly one leading "/", never "//..." or "/\..."
  // (both resolve off-origin in browsers) and never a scheme/host form.
  if (!/^\/(?![/\\])/.test(target)) {
    return undefined;
  }
  return target + query;
}

/** True when a file resolved by resolveStaticFile lives under staticDir's
 * `_next/static/` build-output directory. The immutable-cache decision must
 * be made from the RESOLVED file's location, never the raw request string:
 * resolveStaticFile normalizes the path, so a raw request mentioning
 * "/_next/static/" could resolve to something else entirely — and pinning
 * mutable HTML in caches as `immutable` for a year is cache poisoning. */
export function isImmutableAsset(staticDir: string, file: string): boolean {
  return file.startsWith(join(resolve(staticDir), "_next", "static") + sep);
}

async function handleRequest(
  staticDir: string,
  notFoundFile: string | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const requestPath = req.url ?? "/";

  const redirectTarget = trailingSlashRedirectTarget(requestPath);
  if (redirectTarget !== undefined) {
    res.writeHead(308, { location: redirectTarget });
    res.end();
    return;
  }

  let file: string | undefined;
  try {
    file = (await resolveStaticFile(staticDir, requestPath)) ?? notFoundFile;
  } catch (error) {
    if (error instanceof URIError) {
      // Malformed percent-encoding (e.g. `GET /%`) — a client error, not a
      // missing file and not a reason to crash this shared process (which
      // also runs mcp-server and wiki; see docs/adr/0002).
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Bad request");
      return;
    }
    // Any other unexpected failure (e.g. a permissions error from stat):
    // still must not crash the shared process or leave the request
    // hanging — respond and move on.
    res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end("Internal server error");
    return;
  }

  if (file === undefined) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  const status = file.endsWith(`${sep}404.html`) ? 404 : 200;
  const contentType = CONTENT_TYPES[extname(file)] ?? "application/octet-stream";
  const cacheControl = isImmutableAsset(staticDir, file) ? IMMUTABLE_CACHE_CONTROL : NO_CACHE_CACHE_CONTROL;
  res.writeHead(status, { "content-type": contentType, "cache-control": cacheControl });

  const stream = createReadStream(file);
  // The file can vanish or become unreadable between resolveStaticFile's
  // stat() and the stream's async open() — a deploy swapping the build
  // output, EACCES, EIO. By then handleRequest's promise has already
  // resolved, so createMarketingServer's .catch can't see it; without a
  // listener the stream's 'error' event is an uncaught exception that
  // kills this shared process (mcp-server and wiki included, see
  // docs/adr/0002). This handler must itself never throw.
  stream.on("error", (error) => {
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end("Internal server error");
    } else {
      // Headers (and possibly part of the body) are already on the wire —
      // a clean 500 is impossible; destroy the socket so the client sees
      // a truncated response rather than a complete-looking one.
      res.destroy();
    }
    // eslint-disable-next-line no-console
    console.error("marketing-server: static file stream error", error);
  });
  stream.pipe(res);
}

export function createMarketingServer(options: MarketingServerOptions): { server: Server; close: () => Promise<void> } {
  const staticDir = resolve(options.staticDir);

  // Fail fast at startup rather than silently 404ing every request forever:
  // config/marketing.config.ts's DEFAULT_STATIC_DIR is a hard-coded relative
  // offset from its own file location, with nothing else validating it
  // resolves to a real directory.
  if (!existsSync(staticDir) || !statSync(staticDir).isDirectory()) {
    throw new Error(
      `marketing static directory not found at ${staticDir} — did you run \`pnpm --filter @knowhow/marketing build\`?`,
    );
  }

  // Resolve the static export's 404.html ONCE, here at startup, rather
  // than re-statting it from disk on every single miss — the build output
  // is immutable for the lifetime of this process (a deploy replaces the
  // whole directory and restarts), so its presence can't change under us.
  const notFoundCandidate = join(staticDir, "404.html");
  const notFoundFile = statSync(notFoundCandidate, { throwIfNoEntry: false })?.isFile()
    ? notFoundCandidate
    : undefined;

  const httpServer = createServer((req, res) => {
    handleRequest(staticDir, notFoundFile, req, res).catch((error: unknown) => {
      // handleRequest already catches the errors it knows how to turn into
      // a response (URIError -> 400, anything else -> 500). This is a
      // last-resort guard against an unhandled rejection if writing that
      // response itself throws (e.g. the socket was already closed) —
      // never let it crash the shared process.
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("Internal server error");
      }
      // eslint-disable-next-line no-console
      console.error("marketing-server: unhandled request error", error);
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
