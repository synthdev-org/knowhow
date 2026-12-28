// Transport integration for the memory-costing routes: real node:http socket and fetch(), use cases faked (the real-Postgres
// proof of RLS and member-cannot-write is laws/db/authorization.test.ts, mirroring enrichment-config-handlers.integration.test.ts).
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GetMemoryCosting } from "../../app/get-memory-costing.js";
import { view } from "../../app/memory-costing-fixtures.test-util.js";
import { UpdateMemoryCosting } from "../../app/update-memory-costing.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";
import { buildDeps } from "./http-test-support.js";

async function startServer(deps: AccountsServerDeps) {
  const { server, close } = createAccountsServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
}

const SESSION = (role: "admin" | "member") => ({ execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-1", role, sessionId: "s1" })) });
const HEADERS = { cookie: "knowhow_session=tok", "content-type": "application/json" };

describe("memory-costing routes - transport integration", () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  it("401s without a cookie and 404s when the group is absent", async () => {
    const wired = await startServer(buildDeps({ memoryCosting: { getMemoryCosting: { execute: vi.fn() }, updateMemoryCosting: { execute: vi.fn() }, getMemoryCostingSpend: { execute: vi.fn() } } }));
    close = wired.close;
    expect((await fetch(`${wired.base}/api/accounts/memory-costing`)).status).toBe(401);
    await close();
    const bare = await startServer(buildDeps({ resolveSession: SESSION("admin") }));
    close = bare.close;
    expect((await fetch(`${bare.base}/api/accounts/memory-costing`, { headers: HEADERS })).status).toBe(404);
  });

  it("through the real use cases: a member PUT is 403 and changes nothing, an admin PUT stores for the session's tenant, a body tenant id is 400", async () => {
    let stored = view();
    const memoryCostingAdmin = {
      get: vi.fn(async (_tenantId: string) => stored),
      set: vi.fn(async (_tenantId: string, patch: object) => (stored = view({ ...stored, ...patch, isDefault: false }))),
    };
    const memoryCosting = {
      getMemoryCosting: new GetMemoryCosting({ memoryCostingAdmin }),
      updateMemoryCosting: new UpdateMemoryCosting({ memoryCostingAdmin, expiryEnabled: true, auditLog: () => {} }),
      getMemoryCostingSpend: { execute: vi.fn() },
    };
    const put = (base: string, body: unknown) => fetch(`${base}/api/accounts/memory-costing`, { method: "PUT", headers: HEADERS, body: JSON.stringify(body) });

    const asMember = await startServer(buildDeps({ resolveSession: SESSION("member"), memoryCosting }));
    close = asMember.close;
    const denied = await put(asMember.base, { observationsEnabled: true, perRunTokenCap: 100 });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "forbidden" });
    expect(memoryCostingAdmin.set).not.toHaveBeenCalled();
    expect((await fetch(`${asMember.base}/api/accounts/memory-costing`, { headers: HEADERS })).status).toBe(200); // members may read
    await close();

    const asAdmin = await startServer(buildDeps({ resolveSession: SESSION("admin"), memoryCosting }));
    close = asAdmin.close;
    expect((await put(asAdmin.base, { observationsEnabled: true, perRunTokenCap: 100 })).status).toBe(200);
    expect(memoryCostingAdmin.set).toHaveBeenCalledWith("tenant-1", { observationsEnabled: true, perRunTokenCap: 100 });
    expect((await put(asAdmin.base, { tenantId: "tenant-2", clusterSizeCap: 5 })).status).toBe(400);
    expect((await put(asAdmin.base, { observationsEnabled: true, alertPct: 100 })).status).toBe(400);
    expect(memoryCostingAdmin.set).toHaveBeenCalledOnce();
  });
});
