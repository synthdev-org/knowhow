import type { Meter } from "@opentelemetry/api";
import { describe, expect, it, vi } from "vitest";

import type { SyncEvent } from "@knowhow/connectors-runtime";

import { decodeCursor, encodeCursor } from "../domain/cursor.js";
import { MAX_DATA_FILE_SIZE_BYTES } from "../domain/data-file-filter.js";
import { CodeConnector, type CodeInstanceConfig } from "./code-connector.js";
import { scriptedGitExec } from "./code-test-support.js";

function fakeMeter() {
  const adds: Array<[number, Record<string, unknown> | undefined]> = [];
  const counter = { add: vi.fn((value: number, attributes?: Record<string, unknown>) => adds.push([value, attributes])) };
  const meter = { createCounter: vi.fn(() => counter) } as unknown as Meter;
  return { meter, adds };
}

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

  it("regression: an oversized data file (README.md 'Known gap' — no include/exclude knob) is silently excluded from events but still consumes its plan slot for pagination", async () => {
    const oversizedCsv = "x".repeat(MAX_DATA_FILE_SIZE_BYTES + 1);
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob aaa\tit-tests-by-duration.csv\n100644 blob bbb\tsrc/index.ts\n",
        "show shaHEAD:it-tests-by-duration.csv": oversizedCsv,
        "log -1 --format=%aI shaHEAD -- it-tests-by-duration.csv": "2026-06-01T10:00:00.000Z\n",
        "show shaHEAD:src/index.ts": "export const x = 1;\n",
        "log -1 --format=%aI shaHEAD -- src/index.ts": "2026-06-01T11:00:00.000Z\n",
      }),
    );

    const response = await connector.fetchAll(request({ limit: 1 }));

    // The oversized CSV (sorted first: "it-tests..." < "src/index.ts") never
    // becomes an event, but it's still item 0 of the plan — pagination must
    // reflect that (hasMore stays true, the next cursor's offset advances
    // past it) rather than treating a skip as "this page had fewer items
    // than requested."
    expect(response.events).toEqual([]);
    expect(response.hasMore).toBe(true);
    expect(decodeCursor(response.cursor)).toEqual({ sinceSha: null, targetSha: "shaHEAD", offset: 1 });
  });

  it("increments the data-file-skipped counter with reason 'size_cap' for an oversized data file", async () => {
    const oversizedCsv = "x".repeat(MAX_DATA_FILE_SIZE_BYTES + 1);
    const { meter, adds } = fakeMeter();
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob aaa\tit-tests-by-duration.csv\n",
        "show shaHEAD:it-tests-by-duration.csv": oversizedCsv,
        "log -1 --format=%aI shaHEAD -- it-tests-by-duration.csv": "2026-06-01T10:00:00.000Z\n",
      }),
      meter,
    );

    await connector.fetchAll(request());

    expect(adds).toEqual([[1, { reason: "size_cap" }]]);
  });

  it("increments the data-file-skipped counter with reason 'lockfile' for an always-excluded basename", async () => {
    const { meter, adds } = fakeMeter();
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob aaa\tpackage-lock.json\n",
        "show shaHEAD:package-lock.json": "{}",
        "log -1 --format=%aI shaHEAD -- package-lock.json": "2026-06-01T10:00:00.000Z\n",
      }),
      meter,
    );

    await connector.fetchAll(request());

    expect(adds).toEqual([[1, { reason: "lockfile" }]]);
  });

  it("skips a blob that overflows git's maxBuffer (reason 'too_large') instead of failing the whole page", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { meter, adds } = fakeMeter();
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob aaa\tbig.dat\n100644 blob bbb\tsrc/ok.ts\n",
        "show shaHEAD:big.dat": { throws: { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" } },
        "log -1 --format=%aI shaHEAD -- big.dat": "2026-06-01T10:00:00.000Z\n",
        "show shaHEAD:src/ok.ts": "export const ok = 1;\n",
        "log -1 --format=%aI shaHEAD -- src/ok.ts": "2026-06-01T10:00:00.000Z\n",
      }),
      meter,
    );

    const response = await connector.fetchAll(request());

    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:src/ok.ts" }) },
    ]);
    expect(adds).toEqual([[1, { reason: "too_large" }]]);
    // content is unread, so the log must not claim a 0-byte file
    expect(log).toHaveBeenCalledWith(
      "connectors/code: skipping data file",
      expect.objectContaining({ path: "big.dat", reason: "too_large", bytes: undefined }),
    );
  });

  it("still fails the page on an unrelated git read error", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob aaa\tsrc/a.ts\n",
        "show shaHEAD:src/a.ts": { throws: { code: "EIO", stderr: "disk error" } },
        "log -1 --format=%aI shaHEAD -- src/a.ts": "2026-06-01T10:00:00.000Z\n",
      }),
    );

    await expect(connector.fetchAll(request())).rejects.toMatchObject({ kind: "transient" });
  });

  describe("binary content (NUL byte)", () => {
    it("skips an extension-less/unlisted binary blob, counts it as 'binary', and emits nothing for an 'A' file", async () => {
      const { meter, adds } = fakeMeter();
      const connector = new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\tassets/blob.dat\n",
          "show shaHEAD:assets/blob.dat": "\u0000\u0001PK\u0003\u0004",
          "log -1 --format=%aI shaHEAD -- assets/blob.dat": "2026-06-01T10:00:00.000Z\n",
        }),
        meter,
      );

      const response = await connector.fetchAll(request());

      expect(response.events).toEqual([]);
      expect(adds).toEqual([[1, { reason: "binary" }]]);
    });

    it("emits a delete when a previously-indexed text file ('M') becomes binary", async () => {
      const connector = new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaNew\n",
          "diff --no-renames --name-status shaOld shaNew": "M\tassets/blob.dat\n",
          "show shaNew:assets/blob.dat": "a\u0000b",
          "log -1 --format=%aI shaNew -- assets/blob.dat": "2026-06-01T10:00:00.000Z\n",
        }),
      );

      const response = await connector.fetchChanges(
        request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
      );

      expect(response.events).toEqual([{ type: "delete", sourceId: "backend:main:assets/blob.dat" }]);
    });

    it("still indexes a text file in the same page as a binary one", async () => {
      const connector = new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\tassets/blob.dat\n100644 blob bbb\tsrc/ok.ts\n",
          "show shaHEAD:assets/blob.dat": "\u0000",
          "log -1 --format=%aI shaHEAD -- assets/blob.dat": "2026-06-01T10:00:00.000Z\n",
          "show shaHEAD:src/ok.ts": "export const ok = 1;\n",
          "log -1 --format=%aI shaHEAD -- src/ok.ts": "2026-06-01T10:00:00.000Z\n",
        }),
      );

      const response = await connector.fetchAll(request());

      expect(response.events).toEqual([
        { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:src/ok.ts" }) },
      ]);
    });
  });

  it("never increments the data-file-skipped counter for a file that is indexed", async () => {
    const { meter, adds } = fakeMeter();
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob bbb\tsrc/index.ts\n",
        "show shaHEAD:src/index.ts": "export const x = 1;\n",
        "log -1 --format=%aI shaHEAD -- src/index.ts": "2026-06-01T11:00:00.000Z\n",
      }),
      meter,
    );

    await connector.fetchAll(request());

    expect(adds).toEqual([]);
  });

  it("works without a meter (metrics are optional, never required for correctness)", async () => {
    const oversizedCsv = "x".repeat(MAX_DATA_FILE_SIZE_BYTES + 1);
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaHEAD\n",
        "ls-tree -r shaHEAD": "100644 blob aaa\tit-tests-by-duration.csv\n",
        "show shaHEAD:it-tests-by-duration.csv": oversizedCsv,
        "log -1 --format=%aI shaHEAD -- it-tests-by-duration.csv": "2026-06-01T10:00:00.000Z\n",
      }),
    );

    await expect(connector.fetchAll(request())).resolves.toEqual(
      expect.objectContaining({ events: [] }),
    );
  });

  it("regression: a tracked (status M) data file that grows past the size cap emits a delete instead of silently leaving a stale indexed version orphaned", async () => {
    const oversizedCsv = "x".repeat(MAX_DATA_FILE_SIZE_BYTES + 1);
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaNew\n",
        "diff --no-renames --name-status shaOld shaNew": "M\tdata.csv\n",
        "show shaNew:data.csv": oversizedCsv,
        "log -1 --format=%aI shaNew -- data.csv": "2026-06-02T09:00:00.000Z\n",
      }),
    );

    const response = await connector.fetchChanges(
      request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
    );

    expect(response.events).toEqual([{ type: "delete", sourceId: "backend:main:data.csv" }]);
  });

  it("regression: a brand-new (status A) oversized data file emits neither an upsert nor a delete — it was never indexed", async () => {
    const oversizedCsv = "x".repeat(MAX_DATA_FILE_SIZE_BYTES + 1);
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaNew\n",
        "diff --no-renames --name-status shaOld shaNew": "A\tdata.csv\n",
        "show shaNew:data.csv": oversizedCsv,
        "log -1 --format=%aI shaNew -- data.csv": "2026-06-02T09:00:00.000Z\n",
      }),
    );

    const response = await connector.fetchChanges(
      request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
    );

    expect(response.events).toEqual([]);
  });

  it("regression: a typechange (status T) from a previously-indexed file to a symlink emits a delete, not a stale upsert", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaNew\n",
        "diff --no-renames --name-status shaOld shaNew": "T\tdocs/latest.md\n",
        "ls-tree shaNew -- docs/latest.md": "120000 blob ccc\tdocs/latest.md\n",
      }),
    );

    const response = await connector.fetchChanges(
      request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
    );

    // Deliberately NOT scripting "show shaNew:docs/latest.md" — if the fix
    // regressed and fell through to reading file content for a
    // typechanged-to-symlink path, scriptedGitExec's "no scripted response"
    // error would fail the test instead of silently indexing the link target.
    expect(response.events).toEqual([{ type: "delete", sourceId: "backend:main:docs/latest.md" }]);
  });

  it("regression: a typechange (status T) from a symlink to a real file emits an upsert with the new content", async () => {
    const connector = new CodeConnector(
      [INSTANCE],
      scriptedGitExec({
        "rev-parse --verify main": "shaNew\n",
        "diff --no-renames --name-status shaOld shaNew": "T\tdocs/latest.md\n",
        "ls-tree shaNew -- docs/latest.md": "100644 blob ddd\tdocs/latest.md\n",
        "show shaNew:docs/latest.md": "# Latest\n",
        "log -1 --format=%aI shaNew -- docs/latest.md": "2026-06-03T09:00:00.000Z\n",
      }),
    );

    const response = await connector.fetchChanges(
      request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
    );

    expect(response.events).toEqual([
      { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:docs/latest.md" }) },
    ]);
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

  describe("path filtering (include/exclude)", () => {
    const FILTERED_INSTANCE: CodeInstanceConfig = {
      connectorInstance: "acme-code",
      tenantId: "acme",
      containers: [
        {
          key: "backend",
          repo: "backend",
          repoPath: "/repos/backend",
          branch: "main",
          exclude: ["vendor/**"],
        },
      ],
    };

    it("emits no upsert for a path matching a configured exclude pattern on an 'A' status, and never reads its content", async () => {
      const connector = new CodeConnector(
        [FILTERED_INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\tvendor/lib.js\n100644 blob bbb\tsrc/index.ts\n",
          // Deliberately NOT scripting "show shaHEAD:vendor/lib.js" or its
          // "log -1 ..." companion — if the excluded path's content were
          // ever read, scriptedGitExec's "no scripted response" error would
          // fail this test instead of resolving.
          "show shaHEAD:src/index.ts": "export const x = 1;\n",
          "log -1 --format=%aI shaHEAD -- src/index.ts": "2026-06-01T11:00:00.000Z\n",
        }),
      );

      const response = await connector.fetchAll(request());

      expect(response.events).toEqual([
        { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:src/index.ts" }) },
      ]);
    });

    it("emits a delete for a path that newly matches exclude on an 'M' status", async () => {
      const connector = new CodeConnector(
        [FILTERED_INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaNew\n",
          "diff --no-renames --name-status shaOld shaNew": "M\tvendor/lib.js\n",
        }),
      );

      const response = await connector.fetchChanges(
        request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
      );

      expect(response.events).toEqual([{ type: "delete", sourceId: "backend:main:vendor/lib.js" }]);
    });

    it("emits neither an upsert nor a delete for a path matching exclude on an 'A' status", async () => {
      const connector = new CodeConnector(
        [FILTERED_INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaNew\n",
          "diff --no-renames --name-status shaOld shaNew": "A\tvendor/lib.js\n",
        }),
      );

      const response = await connector.fetchChanges(
        request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
      );

      expect(response.events).toEqual([]);
    });

    it("increments the data-file-skipped counter with reason 'path_filtered' for an excluded path", async () => {
      const { meter, adds } = fakeMeter();
      const connector = new CodeConnector(
        [FILTERED_INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\tvendor/lib.js\n",
        }),
        meter,
      );

      await connector.fetchAll(request());

      expect(adds).toEqual([[1, { reason: "path_filtered" }]]);
    });

    it("indexes a normal source file when a container declares neither include nor exclude", async () => {
      const connector = new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\tsrc/lib.js\n",
          "show shaHEAD:src/lib.js": "module.exports = {};\n",
          "log -1 --format=%aI shaHEAD -- src/lib.js": "2026-06-01T10:00:00.000Z\n",
        }),
      );

      const response = await connector.fetchAll(request());

      expect(response.events).toEqual([
        { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:src/lib.js" }) },
      ]);
    });

    it("skips a built-in default-excluded path (node_modules/) with no configured exclude, never reading its content", async () => {
      const { meter, adds } = fakeMeter();
      const connector = new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\tnode_modules/lib.js\n100644 blob bbb\tbuild.log\n",
        }),
        meter,
      );

      const response = await connector.fetchAll(request());

      expect(response.events).toEqual([]);
      expect(adds).toEqual([
        [1, { reason: "default_excluded" }],
        [1, { reason: "default_excluded" }],
      ]);
    });

    it("counts a credentials file under its own 'secret_excluded' reason", async () => {
      const { meter, adds } = fakeMeter();
      const connector = new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\tconfig/.env\n",
        }),
        meter,
      );

      await connector.fetchAll(request());

      expect(adds).toEqual([[1, { reason: "secret_excluded" }]]);
    });

    it("emits a delete for a modified file that newly matches a default exclude", async () => {
      const connector = new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaNew\n",
          "diff --no-renames --name-status shaOld shaNew": "M\tdist/app.js\n",
        }),
      );

      const response = await connector.fetchChanges(
        request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
      );

      expect(response.events).toEqual([{ type: "delete", sourceId: "backend:main:dist/app.js" }]);
    });

    it("emits a delete for a modified credentials file so a previously indexed .env is purged", async () => {
      const connector = new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaNew\n",
          "diff --no-renames --name-status shaOld shaNew": "M\tconfig/.env\n",
        }),
      );

      const response = await connector.fetchChanges(
        request({ cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
      );

      expect(response.events).toEqual([{ type: "delete", sourceId: "backend:main:config/.env" }]);
    });

    it("indexes a default-excluded path when the container sets defaultExcludes: false", async () => {
      const optedOut: CodeInstanceConfig = {
        ...INSTANCE,
        containers: [{ ...INSTANCE.containers[0]!, defaultExcludes: false }],
      };
      const connector = new CodeConnector(
        [optedOut],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\tvendor/lib.js\n",
          "show shaHEAD:vendor/lib.js": "module.exports = {};\n",
          "log -1 --format=%aI shaHEAD -- vendor/lib.js": "2026-06-01T10:00:00.000Z\n",
        }),
      );

      const response = await connector.fetchAll(request());

      expect(response.events).toEqual([
        { type: "upsert", document: expect.objectContaining({ sourceId: "backend:main:vendor/lib.js" }) },
      ]);
    });

    it("still skips a credentials file when the container sets defaultExcludes: false, never reading it", async () => {
      const optedOut: CodeInstanceConfig = {
        ...INSTANCE,
        containers: [{ ...INSTANCE.containers[0]!, defaultExcludes: false }],
      };
      const { meter, adds } = fakeMeter();
      const connector = new CodeConnector(
        [optedOut],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\t.env\n",
        }),
        meter,
      );

      const response = await connector.fetchAll(request());

      expect(response.events).toEqual([]);
      expect(adds).toEqual([[1, { reason: "secret_excluded" }]]);
    });
  });
});
