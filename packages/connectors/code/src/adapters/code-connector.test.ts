import { describe, expect, it } from "vitest";

import type { SyncEvent } from "@knowhow/connectors-runtime";

import { decodeCursor, encodeCursor } from "../domain/cursor.js";
import { CodeConnector, type CodeInstanceConfig } from "./code-connector.js";
import { scriptedGitExec } from "./code-test-support.js";

const INSTANCE: CodeInstanceConfig = {
  connectorInstance: "acme-code",
  tenantId: "acme",
  containers: [{ key: "backend", repo: "backend", repoPath: "/repos/backend", branch: "main" }],
};

function request(overrides: Partial<{ cursor: string | null; limit: number; containerKey: string; tenantId: string }> = {}) {
  return {
    tenantId: overrides.tenantId ?? "acme",
    containerKey: overrides.containerKey ?? "backend",
    cursor: overrides.cursor ?? null,
    limit: overrides.limit ?? 25,
  };
}

describe("CodeConnector", () => {
  it("declares descriptor.source 'code' with first-class deletion support", () => {
    const connector = new CodeConnector([INSTANCE], scriptedGitExec({}));

    expect(connector.descriptor).toEqual({
      source: "code",
      supportsIncremental: true,
      supportsDeletionEvents: true,
      containerNoun: "repository+branch",
    });
  });

  it("fetchAll enumerates every tracked blob at the resolved branch head as upserts", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob aaa\tREADME.md\n100644 blob bbb\tsrc/index.ts\n",
        "show shaHEAD:README.md": "# hi\n",
        "log -1 --format=%aI shaHEAD -- README.md": "2026-06-01T10:00:00.000Z\n",
        "show shaHEAD:src/index.ts": "export const x = 1;\n",
        "log -1 --format=%aI shaHEAD -- src/index.ts": "2026-06-01T11:00:00.000Z\n",
      }),
    );

    const response = await connector.fetchAll(request());

    expect(response.hasMore).toBe(false);
    expect(response.events).toEqual([
      {
        type: "upsert",
        document: expect.objectContaining({ sourceId: "backend:main:README.md", assertedAt: "2026-06-01T10:00:00.000Z" }),
      },
      {
        type: "upsert",
        document: expect.objectContaining({ sourceId: "backend:main:src/index.ts", assertedAt: "2026-06-01T11:00:00.000Z" }),
      },
    ]);
    expect(decodeCursor(response.cursor)).toEqual({ sinceSha: "shaHEAD", targetSha: null, offset: 0 });
  });

  it("fetchChanges maps a diff's A/M lines to upserts and D lines to delete events", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaNew\n",
        "diff --no-renames --name-status shaOld shaNew": "A\tsrc/new.ts\nD\tREADME.md\n",
        "show shaNew:src/new.ts": "export const y = 2;\n",
        "log -1 --format=%aI shaNew -- src/new.ts": "2026-06-02T09:00:00.000Z\n",
      }),
    );

    const response = await connector.fetchChanges(
      request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
    );

    expect(response.hasMore).toBe(false);
    // Sorted by path: "README.md" < "src/new.ts".
    expect(response.events).toEqual([
      { type: "delete", sourceId: "backend:main:README.md" },
      { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:src/new.ts" }) },
    ]);
  });

  it("fetchChanges with cursor:null behaves like a from-scratch full enumeration (no deletes possible)", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob aaa\tsrc/index.ts\n",
        "show shaHEAD:src/index.ts": "export const x = 1;\n",
        "log -1 --format=%aI shaHEAD -- src/index.ts": "2026-06-01T11:00:00.000Z\n",
      }),
    );

    const response = await connector.fetchChanges(request());

    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:src/index.ts" }) },
    ]);
  });

  it("fetchAll ignores a non-null sinceSha carried in its request cursor and still performs a full tree enumeration", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob aaa\tREADME.md\n100644 blob bbb\tsrc/index.ts\n",
        "show shaHEAD:README.md": "# hi\n",
        "log -1 --format=%aI shaHEAD -- README.md": "2026-06-01T10:00:00.000Z\n",
        "show shaHEAD:src/index.ts": "export const x = 1;\n",
        "log -1 --format=%aI shaHEAD -- src/index.ts": "2026-06-01T11:00:00.000Z\n",
        // Deliberately NOT scripting "diff --no-renames --name-status ..." — if fetchAll ever
        // took the diff branch instead of the full-tree branch, this test would fail with
        // scriptedGitExec's "no scripted response" error instead of resolving.
      }),
    );

    // A cursor with a non-null sinceSha would normally only arise for fetchChanges, but the
    // SPI's cursor is opaque/generic — fetchAll must ignore sinceSha unconditionally rather
    // than only when a caller happens to pass cursor:null (buildPlan's module doc: "fetchAll
    // ... always ignores sinceSha ... a full/live enumeration must never exclude an
    // unmodified-but-still-live file").
    const response = await connector.fetchAll(
      request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
    );

    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:README.md" }) },
      { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:src/index.ts" }) },
    ]);
  });

  it("fetchAll returns upserts sorted by path even when the git tree listing is out of order", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        // Deliberately reversed vs. alphabetical order.
        "ls-tree -r shaHEAD": "100644 blob bbb\tsrc/index.ts\n100644 blob aaa\tREADME.md\n",
        "show shaHEAD:README.md": "# hi\n",
        "log -1 --format=%aI shaHEAD -- README.md": "2026-06-01T10:00:00.000Z\n",
        "show shaHEAD:src/index.ts": "export const x = 1;\n",
        "log -1 --format=%aI shaHEAD -- src/index.ts": "2026-06-01T11:00:00.000Z\n",
      }),
    );

    const response = await connector.fetchAll(request());

    expect(
      response.events.map((event: SyncEvent) => (event.type === "upsert" ? event.document.sourceId : event.sourceId)),
    ).toEqual([
      "backend:main:README.md",
      "backend:main:src/index.ts",
    ]);
  });

  it("pages across multiple calls, freezing the resolved target sha for the whole run", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob aaa\tREADME.md\n100644 blob bbb\tsrc/index.ts\n",
        "show shaHEAD:README.md": "# hi\n",
        "log -1 --format=%aI shaHEAD -- README.md": "2026-06-01T10:00:00.000Z\n",
        "show shaHEAD:src/index.ts": "export const x = 1;\n",
        "log -1 --format=%aI shaHEAD -- src/index.ts": "2026-06-01T11:00:00.000Z\n",
      }),
    );

    const firstPage = await connector.fetchAll(request({ limit: 1 }));
    expect(firstPage.hasMore).toBe(true);
    expect(decodeCursor(firstPage.cursor)).toEqual({ sinceSha: null, targetSha: "shaHEAD", offset: 1 });
    expect(firstPage.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:README.md" }) },
    ]);

    const secondPage = await connector.fetchAll(request({ limit: 1, cursor: firstPage.cursor }));
    expect(secondPage.hasMore).toBe(false);
    expect(secondPage.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:src/index.ts" }) },
    ]);
    expect(decodeCursor(secondPage.cursor)).toEqual({ sinceSha: "shaHEAD", targetSha: null, offset: 0 });
  });

  it("throws a ConnectorError with kind 'permanent' for a request naming an unconfigured tenant/container pair", async () => {
    const connector = new CodeConnector([INSTANCE], scriptedGitExec({}));

    await expect(connector.fetchChanges(request({ containerKey: "unknown" }))).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "permanent",
      message: 'CodeConnector: no configured container for tenant "acme" key "unknown"',
    });
  });

  it("propagates a classified ConnectorError (permanent) for an unknown branch/cursor", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": {
          throws: { stderr: "fatal: ambiguous argument 'main': unknown revision or path not in the working tree." },
        },
      }),
    );

    await expect(connector.fetchChanges(request())).rejects.toMatchObject({ name: "ConnectorError", kind: "permanent" });
  });

  it("propagates a classified ConnectorError (auth) on a permission-denied repository", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({ "rev-parse --verify main": { throws: { code: "EACCES" } } }),
    );

    await expect(connector.fetchChanges(request())).rejects.toMatchObject({ name: "ConnectorError", kind: "auth" });
  });

  it("propagates a classified ConnectorError (transient) on an unrecognized git failure", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({ "rev-parse --verify main": { throws: { stderr: "fatal: unable to read tree (disk I/O error)" } } }),
    );

    await expect(connector.fetchChanges(request())).rejects.toMatchObject({ name: "ConnectorError", kind: "transient" });
  });

  it("rejects constructing two containers that reuse the same key for the same tenant", () => {
    const other: CodeInstanceConfig = {
      connectorInstance: "acme-code-2",
      tenantId: "acme",
      containers: [{ key: "backend", repo: "backend-2", repoPath: "/repos/backend-2", branch: "main" }],
    };

    expect(() => new CodeConnector([INSTANCE, other], scriptedGitExec({}))).toThrow(
      'CodeConnector: container "backend" for tenant "acme" is configured more than once — a container key must be ' +
        "unique per tenant for this source (FetchRequest carries no connectorInstance to disambiguate further).",
    );
  });

  it("allows two instances to reuse the same container key across different tenants", () => {
    const otherTenant: CodeInstanceConfig = {
      connectorInstance: "beta-code",
      tenantId: "beta",
      containers: [{ key: "backend", repo: "backend", repoPath: "/repos/beta-backend", branch: "main" }],
    };

    expect(() => new CodeConnector([INSTANCE, otherTenant], scriptedGitExec({}))).not.toThrow();
  });
});
