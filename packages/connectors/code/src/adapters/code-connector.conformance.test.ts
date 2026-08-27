// Runs THIS connector's own scripted fixtures through connectors/runtime's
// reusable fake-connector CONFORMANCE SUITE (plan-phase-3.md: "Run your
// connector through the fake-connector conformance suite ... using YOUR OWN
// recorded fixtures — this proves you honor the SPI's guarantees, not just
// your own mapping logic"). Every `makeConnector()` below builds a REAL
// `CodeConnector` wired to a scripted `GitExec` stub — never `FakeConnector`
// itself — so this suite exercises this module's actual paging/cursor/
// mapping code, not a restatement of the harness's own self-test.
//
// JUDGMENT CALL: `errorKinds` below covers `auth`, `transient`, and
// `permanent` only — `rate_limited` has no natural analog for a local git
// repository (no API rate limit to hit); see classify-error.ts's own doc
// comment and `runConnectorConformanceSuite`'s acknowledgment that a
// connector "may legitimately be unable to provoke every kind."
import type { FetchRequest } from "@knowhow/connectors-runtime";
import { runConnectorConformanceSuite } from "@knowhow/connectors-runtime";

import { encodeCursor } from "../domain/cursor.js";
import { CodeConnector, type CodeInstanceConfig } from "./code-connector.js";
import { scriptedGitExec } from "./code-test-support.js";

const INSTANCE: CodeInstanceConfig = {
  connectorInstance: "acme-code",
  tenantId: "acme",
  containers: [{ key: "backend", repo: "backend", repoPath: "/repos/backend", branch: "main" }],
};

function request(overrides: Partial<FetchRequest> = {}): FetchRequest {
  return { tenantId: "acme", containerKey: "backend", cursor: null, limit: 1, ...overrides };
}

runConnectorConformanceSuite({
  label: "code",

  paging: {
    makeConnector: () =>
      new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\ta.ts\n100644 blob bbb\tb.ts\n",
          "show shaHEAD:a.ts": "export const a = 1;\n",
          "log -1 --format=%aI shaHEAD -- a.ts": "2026-06-01T10:00:00.000Z\n",
          "show shaHEAD:b.ts": "export const b = 2;\n",
          "log -1 --format=%aI shaHEAD -- b.ts": "2026-06-01T10:05:00.000Z\n",
        }),
      ),
    request: request(),
    expectedPageCount: 2,
    expectedTotalEvents: 2,
  },

  cursorResume: {
    makeConnector: () =>
      new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaHEAD\n",
          "ls-tree -r shaHEAD": "100644 blob aaa\ta.ts\n100644 blob bbb\tb.ts\n",
          "show shaHEAD:a.ts": "export const a = 1;\n",
          "log -1 --format=%aI shaHEAD -- a.ts": "2026-06-01T10:00:00.000Z\n",
          "show shaHEAD:b.ts": "export const b = 2;\n",
          "log -1 --format=%aI shaHEAD -- b.ts": "2026-06-01T10:05:00.000Z\n",
        }),
      ),
    freshRequest: request(),
    // The first page (one file, offset 0, limit 1) advances the offset to
    // 1 and freezes targetSha — the persisted-cursor value a prior partial
    // sync would have saved.
    resumeRequest: request({ cursor: encodeCursor({ sinceSha: null, targetSha: "shaHEAD", offset: 1 }) }),
  },

  deletionSweep: {
    makeDeltaConnector: () =>
      new CodeConnector(
        [INSTANCE],
        scriptedGitExec({
          "rev-parse --verify main": "shaNew\n",
          "diff --no-renames --name-status shaOld shaNew": "A\tnew.ts\nD\told.ts\n",
          "show shaNew:new.ts": "export const y = 2;\n",
          "log -1 --format=%aI shaNew -- new.ts": "2026-06-02T09:00:00.000Z\n",
        }),
      ),
    deltaRequest: request({ limit: 25, cursor: encodeCursor({ sinceSha: "shaOld", targetSha: null, offset: 0 }) }),
    expectedDeletedSourceIds: ["backend:main:old.ts"],

    liveContainers: [
      {
        makeConnector: () =>
          new CodeConnector(
            [INSTANCE],
            scriptedGitExec({
              "rev-parse --verify main": "shaNew\n",
              "ls-tree -r shaNew": "100644 blob aaa\tnew.ts\n100644 blob bbb\tkeep.ts\n",
              "show shaNew:new.ts": "export const y = 2;\n",
              "log -1 --format=%aI shaNew -- new.ts": "2026-06-02T09:00:00.000Z\n",
              "show shaNew:keep.ts": "export const keep = 3;\n",
              "log -1 --format=%aI shaNew -- keep.ts": "2026-05-01T09:00:00.000Z\n",
            }),
          ),
        request: request({ limit: 25 }),
      },
    ],
    // "old.ts" was indexed by an earlier sync but is no longer part of the
    // live (current) tree fetchAll enumerates — the sweep must delete it.
    indexedSourceIds: ["backend:main:new.ts", "backend:main:keep.ts", "backend:main:old.ts"],
    expectedSweepDeletes: ["backend:main:old.ts"],
  },

  errorKinds: [
    {
      kind: "auth",
      makeConnector: () =>
        new CodeConnector([INSTANCE], scriptedGitExec({ "rev-parse --verify main": { throws: { code: "EACCES" } } })),
      request: request(),
    },
    {
      kind: "permanent",
      makeConnector: () =>
        new CodeConnector(
          [INSTANCE],
          scriptedGitExec({
            "rev-parse --verify main": {
              throws: { stderr: "fatal: ambiguous argument 'main': unknown revision or path not in the working tree." },
            },
          }),
        ),
      request: request(),
    },
    {
      kind: "transient",
      makeConnector: () =>
        new CodeConnector(
          [INSTANCE],
          scriptedGitExec({ "rev-parse --verify main": { throws: { stderr: "fatal: unable to read tree (disk I/O error)" } } }),
        ),
      request: request(),
    },
  ],
});
