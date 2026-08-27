// A new, wiki-owned minimal fake Confluence server (docs/plans/
// plan-complete-wiki.md Phase 5), test-only: a local `node:http` server with
// Confluence-content-API-shaped fixtures for the three endpoints
// `ConfluenceWriteClient` (confluence-write-client.ts) actually calls —
// `GET /rest/api/content` (title search), `POST /rest/api/content`
// (create), `PUT /rest/api/content/:id` (update, optimistic-concurrency
// version-checked). Used by this phase's own
// `confluence-write-client.integration.test.ts` (against a REAL HTTP
// transport, proving the client honors its port contract over the wire, not
// just against a scripted `fetch` stub) and, unchanged, by a later phase's
// CLI E2E.
//
// **Deliberately NOT a reuse of `connectors/confluence`'s own
// `adapters/confluence-test-support.ts`** (a `plan-review` blocking finding,
// pass 2: that file's own header comment states it is "NOT exported from the
// barrel ... internal to the confluence module, not part of its public
// surface" — importing it from wiki/'s test suite would be both a deep
// import past connectors-confluence's barrel, architecture rule 14, AND an
// undeclared `wiki -> connectors-confluence` module edge nothing in this
// plan justifies, even for test-only scaffolding). It is also shaped
// differently on purpose: that file is a scripted-`fetch` stub (no real
// transport, GET-only, read-side pagination-shaped); this file is a REAL
// listening HTTP server with in-memory CREATE/UPDATE/version-conflict
// semantics, since that is what this phase's own write-path integration
// test needs to prove. The resulting small amount of fixture-shape
// duplication is scoped entirely to wiki/'s own test tree.
import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";

export interface FakeConfluencePage {
  readonly id: string;
  readonly spaceKey: string;
  readonly parentId: string | null;
  readonly title: string;
  readonly storageHtml: string;
  readonly version: number;
}

export interface SeedFakeConfluencePageInput {
  readonly spaceKey: string;
  readonly title: string;
  readonly parentId?: string | null;
  readonly storageHtml?: string;
  readonly version?: number;
}

/**
 * Optional TLS material — plain PEM strings. Without it (the default,
 * unchanged from Phase 5's own shape) the server listens over plain HTTP,
 * exactly as before, for `confluence-write-client.integration.test.ts`'s
 * own `ALWAYS_ALLOWED`-guarded test, which never goes through the REAL
 * production `isAllowedConfluenceBaseUrlInProduction` guard. A later phase's
 * genuine CLI-subprocess E2E, by contrast, exercises `wiki-admin-cli.ts`'s
 * own composition-root wiring UNMODIFIED — including that real guard, whose
 * `url.protocol !== "https:"` check (net-guards's `isAllowedHostInProduction`,
 * unconditional even with `allowPrivateNetwork: true` — see that file's own
 * header comment) means a plain-HTTP fake server can never satisfy it. This
 * option lets that one E2E stand up a REAL (self-signed, test-only) TLS
 * listener instead, without touching the guard itself or this server's
 * existing plain-HTTP behavior for every other caller.
 */
export interface FakeConfluenceServerTlsOptions {
  readonly cert: string;
  readonly key: string;
}

export interface StartFakeConfluenceServerOptions {
  readonly tls?: FakeConfluenceServerTlsOptions;
}

export interface FakeConfluenceServer {
  readonly baseUrl: string;
  /** Live snapshot access, keyed by Confluence page id — reflects every
   *  create/update this server has handled so far, for test assertions
   *  (e.g. "the resulting page tree/content"). */
  readonly pages: ReadonlyMap<string, FakeConfluencePage>;
  /** Directly inserts a page bypassing HTTP — simulates "a same-titled page
   *  already exists under the root from a prior manual setup," the scenario
   *  `RunConfluenceExport`'s `findPageByTitle`-then-adopt safety net exists
   *  for (docs/plans/plan-complete-wiki.md Phase 5). */
  seed(input: SeedFakeConfluencePageInput): FakeConfluencePage;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf-8");
  return raw.length === 0 ? undefined : (JSON.parse(raw) as unknown);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(raw);
}

function toContentPayload(page: FakeConfluencePage): unknown {
  return { id: page.id, type: "page", title: page.title, version: { number: page.version } };
}

/** Confluence's real create/update body shape nests storage HTML under
 *  `body.storage.value` — matches what `ConfluenceWriteClient.createPage`/
 *  `updatePage` actually send (confluence-write-client.ts). */
function extractStorageHtml(body: Record<string, unknown>): string {
  const bodyField = body.body;
  if (isRecord(bodyField) && isRecord(bodyField.storage) && typeof bodyField.storage.value === "string") {
    return bodyField.storage.value;
  }
  return "";
}

// GET /rest/api/content?spaceKey=...&title=... — findPageByTitle. Deliberately
// scoped to (spaceKey, title) only, never parentId — mirrors the REAL
// Confluence search API's own limitation this plan's "Disclosed limitation"
// note names (Confluence's search API doesn't cheaply filter by parent
// either).
function handleFindByTitle(url: URL, res: http.ServerResponse, pages: ReadonlyMap<string, FakeConfluencePage>): void {
  const spaceKey = url.searchParams.get("spaceKey");
  const title = url.searchParams.get("title");
  const match = [...pages.values()].find((page) => page.spaceKey === spaceKey && page.title === title);
  sendJson(res, 200, { results: match ? [toContentPayload(match)] : [] });
}

// POST /rest/api/content — createPage.
async function handleCreatePage(req: http.IncomingMessage, res: http.ServerResponse, pages: Map<string, FakeConfluencePage>): Promise<void> {
  const body = await readJsonBody(req);
  if (!isRecord(body) || typeof body.title !== "string" || !isRecord(body.space) || typeof body.space.key !== "string") {
    sendJson(res, 400, { message: "fake-confluence-server: malformed create body" });
    return;
  }
  const ancestors = Array.isArray(body.ancestors) ? body.ancestors : [];
  const firstAncestor = ancestors[0];
  const parentId = isRecord(firstAncestor) && typeof firstAncestor.id === "string" ? firstAncestor.id : null;

  const page: FakeConfluencePage = {
    id: randomUUID(),
    spaceKey: body.space.key,
    parentId,
    title: body.title,
    storageHtml: extractStorageHtml(body),
    version: 1,
  };
  pages.set(page.id, page);
  sendJson(res, 200, toContentPayload(page));
}

// PUT /rest/api/content/:id — updatePage, optimistic-concurrency
// version-checked (a real Confluence 409 on a stale version).
async function handleUpdatePage(req: http.IncomingMessage, res: http.ServerResponse, pages: Map<string, FakeConfluencePage>, id: string): Promise<void> {
  const existing = pages.get(id);
  if (!existing) {
    sendJson(res, 404, { message: "fake-confluence-server: no such page" });
    return;
  }
  const body = await readJsonBody(req);
  if (!isRecord(body) || typeof body.title !== "string" || !isRecord(body.version) || typeof body.version.number !== "number") {
    sendJson(res, 400, { message: "fake-confluence-server: malformed update body" });
    return;
  }
  if (body.version.number !== existing.version) {
    sendJson(res, 409, { message: "fake-confluence-server: version conflict" });
    return;
  }
  const updated: FakeConfluencePage = {
    ...existing,
    title: body.title,
    storageHtml: extractStorageHtml(body),
    version: existing.version + 1,
  };
  pages.set(id, updated);
  sendJson(res, 200, toContentPayload(updated));
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse, pages: Map<string, FakeConfluencePage>): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");

  if (req.method === "GET" && url.pathname === "/rest/api/content") {
    handleFindByTitle(url, res, pages);
    return;
  }

  if (req.method === "POST" && url.pathname === "/rest/api/content") {
    await handleCreatePage(req, res, pages);
    return;
  }

  const updateMatch = /^\/rest\/api\/content\/([^/]+)$/.exec(url.pathname);
  if (req.method === "PUT" && updateMatch) {
    await handleUpdatePage(req, res, pages, updateMatch[1]!);
    return;
  }

  sendJson(res, 404, { message: "fake-confluence-server: no such route" });
}

/**
 * Starts the fake server on an ephemeral localhost port. Test-only —
 * `beforeAll`/`afterAll` starts and `close()`s one instance per test file,
 * mirroring every other real-dependency integration suite in this repo
 * (rule-testing rule 7).
 */
export async function startFakeConfluenceServer(options?: StartFakeConfluenceServerOptions): Promise<FakeConfluenceServer> {
  const pages = new Map<string, FakeConfluencePage>();

  const requestListener: http.RequestListener = (req, res) => {
    void handleRequest(req, res, pages).catch((error: unknown) => {
      // A malformed test request (e.g. invalid JSON body) — surface as a 500
      // rather than hanging the connection open.
      sendJson(res, 500, { message: `fake-confluence-server: ${String(error)}` });
    });
  };
  const server = options?.tls ? https.createServer({ cert: options.tls.cert, key: options.tls.key }, requestListener) : http.createServer(requestListener);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const protocol = options?.tls ? "https" : "http";

  return {
    baseUrl: `${protocol}://127.0.0.1:${address.port}`,
    pages,
    seed(input: SeedFakeConfluencePageInput): FakeConfluencePage {
      const page: FakeConfluencePage = {
        id: randomUUID(),
        spaceKey: input.spaceKey,
        parentId: input.parentId ?? null,
        title: input.title,
        storageHtml: input.storageHtml ?? "",
        version: input.version ?? 1,
      };
      pages.set(page.id, page);
      return page;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
