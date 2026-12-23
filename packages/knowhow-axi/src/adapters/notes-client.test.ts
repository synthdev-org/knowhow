import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { createNotesClient, NotesTransportError } from "./notes-client.js";

const KEY = "knk_secret_key_value";
let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<URL> {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return new URL(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
}

describe("createNotesClient", () => {
  it("sends the bearer key, JSON body and query, and parses the JSON answer", async () => {
    let seen: { url?: string; auth?: string; type?: string; body: string } = { body: "" };
    const baseUrl = await listen((req, res) => {
      seen = { url: req.url, auth: req.headers.authorization, type: req.headers["content-type"], body: "" };
      req.on("data", (c) => (seen.body += c));
      req.on("end", () => {
        res.writeHead(202, { "content-type": "application/json", "retry-after": "3" });
        res.end('{"status":"accepted"}');
      });
    });
    const client = createNotesClient({ baseUrl, key: KEY, timeoutMs: 2000 });
    const res = await client.request({ method: "PUT", path: "/v1/notes/a%2Fb", query: { scope: "mine" }, json: { title: "t" } });
    expect(res).toEqual({ status: 202, body: { status: "accepted" }, retryAfter: "3" });
    expect(seen).toMatchObject({ url: "/v1/notes/a%2Fb?scope=mine", auth: `Bearer ${KEY}`, type: "application/json", body: '{"title":"t"}' });
  });

  it("keeps a base path prefix", async () => {
    let url = "";
    const baseUrl = await listen((req, res) => {
      url = req.url ?? "";
      res.end("{}");
    });
    await createNotesClient({ baseUrl: new URL("/notes/", baseUrl), key: KEY, timeoutMs: 2000 }).request({ method: "GET", path: "/v1/notes" });
    expect(url).toBe("/notes/v1/notes");
  });

  it("returns an undefined body for a non-JSON answer", async () => {
    const baseUrl = await listen((_req, res) => res.end("<html>"));
    const res = await createNotesClient({ baseUrl, key: KEY, timeoutMs: 2000 }).request({ method: "GET", path: "/x" });
    expect(res.body).toBeUndefined();
  });

  it("never follows a 3xx (the key must not travel to the Location target)", async () => {
    let targetHits = 0;
    const target = createServer((_req, res) => {
      targetHits += 1;
      res.end("{}");
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}/`;
    const baseUrl = await listen((_req, res) => {
      res.writeHead(307, { location: targetUrl });
      res.end();
    });
    const error = await createNotesClient({ baseUrl, key: KEY, timeoutMs: 2000 }).request({ method: "GET", path: "/v1/notes" }).catch((e: unknown) => e);
    await new Promise<void>((resolve) => target.close(() => resolve()));
    expect(error).toBeInstanceOf(NotesTransportError);
    expect((error as NotesTransportError).retryable).toBe(false);
    expect(targetHits).toBe(0);
  });

  it("maps connection refused and timeouts to retryable transport errors without leaking the key", async () => {
    const baseUrl = await listen((_req, res) => res.end("{}"));
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    const refused = await createNotesClient({ baseUrl, key: KEY, timeoutMs: 2000 }).request({ method: "GET", path: "/x" }).catch((e: unknown) => e as NotesTransportError);
    expect(refused).toMatchObject({ detail: "connection refused", retryable: true });

    const hanging = await listen(() => undefined);
    const timedOut = await createNotesClient({ baseUrl: hanging, key: KEY, timeoutMs: 50 }).request({ method: "GET", path: "/x" }).catch((e: unknown) => e as NotesTransportError);
    expect(timedOut).toMatchObject({ detail: "timed out after 50ms", retryable: true });
    expect(String((timedOut as Error).message) + String((refused as Error).message)).not.toContain(KEY);
  });
});
