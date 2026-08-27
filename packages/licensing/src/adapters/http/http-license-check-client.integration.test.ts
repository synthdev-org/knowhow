// Integration test — a REAL local `http.createServer`, per
// docs/rules/rule-testing.md rule 7 ("integration tests must use real
// dependencies ... real HTTP client against a contract"). No Postgres/docker
// needed: this suite spins up its own server on 127.0.0.1 with a random free
// port and tears it down afterward. Mirrors the header-comment convention of
// packages/embedding/src/adapters/xenova-embedder.integration.test.ts and
// packages/identity/src/adapters/postgres/*.integration.test.ts (this one's
// "real dependency" is a real TCP/HTTP server + real jose signing, not a
// container).

import type { AddressInfo } from "node:net";
import * as http from "node:http";

import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { HttpLicenseCheckClient } from "./http-license-check-client.js";

async function startServer(handler: http.RequestListener): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
  });
}

describe("HttpLicenseCheckClient (real local HTTP server)", () => {
  let responsePublicKeyPem: string;
  let signResponse: (result: "active" | "revoked") => Promise<string>;
  let signWithWrongKey: (result: "active" | "revoked") => Promise<string>;

  let activeServer: { url: string; close: () => Promise<void> } | undefined;

  beforeAll(async () => {
    const correctPair = await generateKeyPair("EdDSA");
    const wrongPair = await generateKeyPair("EdDSA");
    responsePublicKeyPem = await exportSPKI(correctPair.publicKey);

    signResponse = (result) => new SignJWT({ result }).setProtectedHeader({ alg: "EdDSA" }).sign(correctPair.privateKey);
    signWithWrongKey = (result) => new SignJWT({ result }).setProtectedHeader({ alg: "EdDSA" }).sign(wrongPair.privateKey);
  });

  afterEach(async () => {
    await activeServer?.close();
    activeServer = undefined;
  });

  function client(url: string, timeoutMs = 2_000): HttpLicenseCheckClient {
    return new HttpLicenseCheckClient({ endpointUrl: url, responsePublicKeyPem, timeoutMs });
  }

  it("returns active for a correctly-signed 200 response", async () => {
    const token = await signResponse("active");
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token }));
    });

    const result = await client(activeServer.url).check("license-1", "instance-1");

    expect(result).toEqual({ result: "active" });
  });

  it("returns revoked for a correctly-signed 200 response", async () => {
    const token = await signResponse("revoked");
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token }));
    });

    const result = await client(activeServer.url).check("license-1", "instance-1");

    expect(result).toEqual({ result: "revoked" });
  });

  it("returns unreachable on a non-2xx status", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "boom" }));
    });

    const result = await client(activeServer.url).check("license-1", "instance-1");

    expect(result).toEqual({ result: "unreachable" });
  });

  it("returns unreachable, bounded by timeoutMs, when the server never responds", async () => {
    activeServer = await startServer((_req, _res) => {
      // Deliberately never call res.end() — simulates a hung/unreachable
      // upstream. The test's own runtime is bounded by timeoutMs, not a
      // sleep (rule-testing rule 6).
    });

    const started = Date.now();
    const result = await client(activeServer.url, 50).check("license-1", "instance-1");
    const elapsedMs = Date.now() - started;

    expect(result).toEqual({ result: "unreachable" });
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("returns unreachable on malformed JSON", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{not valid json");
    });

    const result = await client(activeServer.url).check("license-1", "instance-1");

    expect(result).toEqual({ result: "unreachable" });
  });

  it("returns unreachable for a forged 'active' response signed by the wrong key", async () => {
    const token = await signWithWrongKey("active");
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token }));
    });

    const result = await client(activeServer.url).check("license-1", "instance-1");

    expect(result).toEqual({ result: "unreachable" });
  });

  it("returns unreachable for a forged 'revoked' response signed by the wrong key", async () => {
    const token = await signWithWrongKey("revoked");
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token }));
    });

    const result = await client(activeServer.url).check("license-1", "instance-1");

    expect(result).toEqual({ result: "unreachable" });
  });

  it("returns unreachable for an unsigned plain-JSON body with no token wrapper", async () => {
    activeServer = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: "active" }));
    });

    const result = await client(activeServer.url).check("license-1", "instance-1");

    expect(result).toEqual({ result: "unreachable" });
  });

  it("POSTs licenseId and instanceId as JSON in the request body", async () => {
    const token = await signResponse("active");
    let capturedBody = "";
    activeServer = await startServer(async (req, res) => {
      capturedBody = await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token }));
    });

    await client(activeServer.url).check("license-xyz", "instance-abc");

    expect(JSON.parse(capturedBody)).toEqual({ licenseId: "license-xyz", instanceId: "instance-abc" });
  });
});
