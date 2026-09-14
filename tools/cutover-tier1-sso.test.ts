// Unit tests for tools/cutover-tier1-sso.ts (docs/rules/rule-testing.md rule 1 — new,
// branchy, safety-critical logic requires a unit test in the same change; rule 7's real-Postgres
// distinguisher is why the sole-writer/write-isolation suites live in the sibling
// *.integration.test.ts file instead). Every collaborator here is faked at its port
// (MarkerFile/QueryExecutor/CutoverTenantStatusStore/ContainerControl/the injected
// runDeltaSyncWindow), matching the pyramid's "unit tests are the default and the majority"
// shape and plan-knowhow-phase-3.md Phase 4's own Tests subsection, which names each scenario
// below explicitly.

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type CutoverTenantStatusStore,
  type DeltaSyncWindowResult,
  type MarkerFile,
  type QueryExecutor,
  MARKER_STALE_BUFFER_MS,
  claimCutoverMarker,
  checkSingleInstanceTopology,
  checkSoleWriter,
  decideCutoverOutcome,
  findWriteAccessViolations,
  loadAppServerDbRoleFromEnv,
  loadMarkerPathFromEnv,
  loadReconcilePollIntervalMsFromEnv,
  loadReconcileTimeoutMsFromEnv,
  runCutover,
} from "./cutover-tier1-sso.js";

const RECONCILE_TIMEOUT_MS = 15 * 60_000;
const STALE_THRESHOLD_MS = RECONCILE_TIMEOUT_MS + MARKER_STALE_BUFFER_MS;

// -------------------------------------------------------------------------------------------
// Fakes
// -------------------------------------------------------------------------------------------

interface FakeMarker extends MarkerFile {
  deleteCalls: number;
}

/** In-memory MarkerFile fake. `existingAgeMs` seeds a pre-existing marker of that age; omitted
 *  means no marker exists yet — mirrors the real fs-based marker's two observable states. */
function createFakeMarker(existingAgeMs: number | null = null): FakeMarker {
  let exists = existingAgeMs !== null;
  let ageMs = existingAgeMs;
  const marker: FakeMarker = {
    deleteCalls: 0,
    async tryCreate() {
      if (exists) return false;
      exists = true;
      ageMs = 0;
      return true;
    },
    async readAgeMs() {
      return exists ? ageMs : null;
    },
    async delete() {
      marker.deleteCalls += 1;
      exists = false;
      ageMs = null;
    },
  };
  return marker;
}

type FakeWriteAccessRow = { role: string; direct: boolean; transitive: boolean };

function fakeCheckExecutor(opts: {
  writeAccessRowsByTable?: Record<string, FakeWriteAccessRow[]>;
  topologyRows?: { client_addr: string | null; application_name: string | null }[];
}): QueryExecutor {
  return {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes("pg_stat_activity")) {
        return { rows: (opts.topologyRows ?? []) as never[] };
      }
      const table = params?.[0] as string;
      return { rows: (opts.writeAccessRowsByTable?.[table] ?? []) as never[] };
    },
  };
}

interface FakeStoreState {
  failedAttempts: number;
  quarantined: boolean;
  reason?: string;
}

function createFakeStore(seed: Record<string, number> = {}): CutoverTenantStatusStore & {
  state: Map<string, FakeStoreState>;
} {
  const state = new Map<string, FakeStoreState>(
    Object.entries(seed).map(([tenantId, failedAttempts]) => [tenantId, { failedAttempts, quarantined: false }]),
  );
  return {
    state,
    async incrementFailedAttempts(tenantId) {
      const row = state.get(tenantId) ?? { failedAttempts: 0, quarantined: false };
      row.failedAttempts += 1;
      state.set(tenantId, row);
      return row.failedAttempts;
    },
    async quarantine(tenantId, reason) {
      const row = state.get(tenantId) ?? { failedAttempts: 0, quarantined: false };
      row.quarantined = true;
      row.reason = reason;
      state.set(tenantId, row);
    },
  };
}

// -------------------------------------------------------------------------------------------
// Step 2 — marker/resume/concurrency logic
// -------------------------------------------------------------------------------------------

describe("claimCutoverMarker", () => {
  it("no marker present — creates it, claims with resumed: false, and never deletes anything", async () => {
    const marker = createFakeMarker(null);
    const result = await claimCutoverMarker(marker, STALE_THRESHOLD_MS);
    expect(result).toEqual({ outcome: "claimed", resumed: false });
    expect(marker.deleteCalls).toBe(0);
  });

  it("marker present and older than the stale threshold — deletes it, retries the create, resumes", async () => {
    const previousAgeMs = STALE_THRESHOLD_MS + 60_000; // clearly stale
    const marker = createFakeMarker(previousAgeMs);
    const result = await claimCutoverMarker(marker, STALE_THRESHOLD_MS);
    expect(result).toEqual({ outcome: "claimed", resumed: true, previousMarkerAgeMs: previousAgeMs });
    expect(marker.deleteCalls).toBe(1);
  });

  it("marker present and younger than the stale threshold — rejects without deleting the other invocation's marker", async () => {
    const marker = createFakeMarker(60_000); // well within the window
    const result = await claimCutoverMarker(marker, STALE_THRESHOLD_MS);
    expect(result).toEqual({ outcome: "rejected" });
    expect(marker.deleteCalls).toBe(0);
  });

  it("the check-and-claim is a single O_CREAT|O_EXCL call — two simulated concurrent attempts never both succeed", async () => {
    const sharedMarker = createFakeMarker(null);
    const first = await claimCutoverMarker(sharedMarker, STALE_THRESHOLD_MS);
    const second = await claimCutoverMarker(sharedMarker, STALE_THRESHOLD_MS);
    expect(first.outcome).toBe("claimed");
    expect(second.outcome).toBe("rejected");
  });

  it("marker vanishes between a failed create and the age read (a sibling invocation just finished) — retries and claims", async () => {
    let existsForCreate = true;
    const marker: MarkerFile = {
      async tryCreate() {
        if (existsForCreate) {
          existsForCreate = false; // "vanishes" for the retry below
          return false;
        }
        return true;
      },
      async readAgeMs() {
        return null; // vanished
      },
      async delete() {
        // never called on this path — nothing to delete
      },
    };
    const result = await claimCutoverMarker(marker, STALE_THRESHOLD_MS);
    expect(result).toEqual({ outcome: "claimed", resumed: false });
  });
});

// -------------------------------------------------------------------------------------------
// Step 0 — single-instance topology check
// -------------------------------------------------------------------------------------------

describe("checkSingleInstanceTopology", () => {
  it("passes with exactly one distinct client_addr/application_name combination", async () => {
    const executor = fakeCheckExecutor({
      topologyRows: [{ client_addr: "10.0.0.5", application_name: "apps-server" }],
    });
    const result = await checkSingleInstanceTopology(executor, "knowhow_app");
    expect(result.ok).toBe(true);
    expect(result.connections).toHaveLength(1);
  });

  it("passes with zero connections (apps/server not currently connected)", async () => {
    const executor = fakeCheckExecutor({ topologyRows: [] });
    const result = await checkSingleInstanceTopology(executor, "knowhow_app");
    expect(result.ok).toBe(true);
  });

  it("fails with two or more distinct combinations", async () => {
    const executor = fakeCheckExecutor({
      topologyRows: [
        { client_addr: "10.0.0.5", application_name: "apps-server" },
        { client_addr: "10.0.0.6", application_name: "apps-server" },
      ],
    });
    const result = await checkSingleInstanceTopology(executor, "knowhow_app");
    expect(result.ok).toBe(false);
    expect(result.connections).toHaveLength(2);
  });
});

// -------------------------------------------------------------------------------------------
// Step 1 — sole-writer check
// -------------------------------------------------------------------------------------------

describe("findWriteAccessViolations / checkSoleWriter", () => {
  it("catches a role with a direct write grant", async () => {
    const executor = fakeCheckExecutor({
      writeAccessRowsByTable: {
        "accounts.oidc_config": [{ role: "rogue_direct", direct: true, transitive: false }],
      },
    });
    const violations = await findWriteAccessViolations(executor, "accounts.oidc_config", "knowhow_app");
    expect(violations).toEqual(["rogue_direct"]);
  });

  it("catches a role that only inherits write access transitively through membership", async () => {
    const executor = fakeCheckExecutor({
      writeAccessRowsByTable: {
        "accounts.oidc_config": [{ role: "rogue_transitive", direct: false, transitive: true }],
      },
    });
    const violations = await findWriteAccessViolations(executor, "accounts.oidc_config", "knowhow_app");
    expect(violations).toEqual(["rogue_transitive"]);
  });

  it("catches a role effectively covered by a predefined role like pg_write_all_data", async () => {
    // The query itself resolves pg_write_all_data membership into `transitive: true` — this
    // fake simply exercises the same code path a real pg_write_all_data member would hit.
    const executor = fakeCheckExecutor({
      writeAccessRowsByTable: {
        "accounts.oidc_config": [{ role: "rogue_predefined_member", direct: false, transitive: true }],
      },
    });
    const violations = await findWriteAccessViolations(executor, "accounts.oidc_config", "knowhow_app");
    expect(violations).toEqual(["rogue_predefined_member"]);
  });

  it("passes only when every role's effective privilege resolves clean", async () => {
    const executor = fakeCheckExecutor({
      writeAccessRowsByTable: {
        "accounts.oidc_config": [{ role: "innocent", direct: false, transitive: false }],
      },
    });
    const violations = await findWriteAccessViolations(executor, "accounts.oidc_config", "knowhow_app");
    expect(violations).toEqual([]);
  });

  it("checkSoleWriter aggregates violations across all three tables, not just the first", async () => {
    const executor = fakeCheckExecutor({
      writeAccessRowsByTable: {
        "accounts.oidc_config": [{ role: "rogue_a", direct: true, transitive: false }],
        "accounts.oidc_identity": [{ role: "rogue_b", direct: false, transitive: true }],
        "accounts.oidc_login_attempt": [],
      },
    });
    const result = await checkSoleWriter(executor, "knowhow_app");
    expect(result.ok).toBe(false);
    expect(result.roles).toEqual(["rogue_a", "rogue_b"]);
  });

  it("checkSoleWriter passes when no table has any violation", async () => {
    const executor = fakeCheckExecutor({ writeAccessRowsByTable: {} });
    const result = await checkSoleWriter(executor, "knowhow_app");
    expect(result).toEqual({ ok: true, roles: [] });
  });
});

// -------------------------------------------------------------------------------------------
// Step 4a/4b — bounded-retry/quarantine decision logic. "Attempt" = one whole invocation (one
// DeltaSyncWindowResult), never a single 30-second poll — see cutover-tier1-sso.ts's own header
// comment. Each `it` below simulates a SEQUENCE of invocations against the SAME persisted fake
// store, since the counter's cumulative-across-invocations behavior is exactly what's under test.
// -------------------------------------------------------------------------------------------

describe("decideCutoverOutcome — bounded retry/quarantine logic", () => {
  function cleanWindow(): DeltaSyncWindowResult {
    return { clean: true, stillFailing: [], pollsRun: 1 };
  }
  function dirtyWindow(stillFailing: string[]): DeltaSyncWindowResult {
    return { clean: false, stillFailing, pollsRun: 1 };
  }

  it("clean on the first invocation proceeds straight to completed, quarantining nobody", async () => {
    const store = createFakeStore();
    const decision = await decideCutoverOutcome(store, cleanWindow());
    expect(decision).toEqual({ outcome: "completed", quarantinedTenantIds: [], tenantsFailing: [] });
    expect(store.state.size).toBe(0);
  });

  it("a tenant failing on invocation N then reconciling cleanly on N+1 is never quarantined, and failed_attempts stays at 1 (not reset)", async () => {
    const store = createFakeStore();

    const invocation1 = await decideCutoverOutcome(store, dirtyWindow(["tenant-a"]));
    expect(invocation1.outcome).toBe("aborted");
    expect(invocation1.tenantsFailing).toEqual(["tenant-a"]);
    expect(store.state.get("tenant-a")?.failedAttempts).toBe(1);

    const invocation2 = await decideCutoverOutcome(store, cleanWindow());
    expect(invocation2.outcome).toBe("completed");
    expect(invocation2.quarantinedTenantIds).toEqual([]);
    // Left at 1, not reset to zero — the specific behavior change from the earlier buggy draft.
    expect(store.state.get("tenant-a")?.failedAttempts).toBe(1);
    expect(store.state.get("tenant-a")?.quarantined).toBe(false);
  });

  it("two NON-consecutive failures (fail, clean, fail) quarantine on the second cumulative failure — the regression test for the resettable-counter bug", async () => {
    const store = createFakeStore();

    await decideCutoverOutcome(store, dirtyWindow(["tenant-a"])); // invocation 1: fail (count -> 1)
    await decideCutoverOutcome(store, cleanWindow()); // invocation 2: clean, untouched
    const invocation3 = await decideCutoverOutcome(store, dirtyWindow(["tenant-a"])); // invocation 3: fail again

    expect(store.state.get("tenant-a")?.failedAttempts).toBe(2);
    expect(store.state.get("tenant-a")?.quarantined).toBe(true);
    expect(invocation3.outcome).toBe("completed"); // sole tenant newly quarantined -> proceeds
    expect(invocation3.quarantinedTenantIds).toEqual(["tenant-a"]);
  });

  it("two CONSECUTIVE failing invocations quarantine on the second, while an unrelated clean tenant's cutover is unaffected", async () => {
    const store = createFakeStore();

    const invocation1 = await decideCutoverOutcome(store, dirtyWindow(["tenant-a"]));
    expect(invocation1.outcome).toBe("aborted");

    const invocation2 = await decideCutoverOutcome(store, dirtyWindow(["tenant-a"]));
    expect(invocation2.outcome).toBe("completed");
    expect(invocation2.quarantinedTenantIds).toEqual(["tenant-a"]);
    expect(store.state.get("tenant-a")?.failedAttempts).toBe(2);
    // tenant-b was never in a stillFailing set at all — its cutover proceeded untouched.
    expect(store.state.has("tenant-b")).toBe(false);
  });

  it("mixed-batch: one tenant on its 2nd cumulative miss (quarantined) and another on only its 1st miss — aborts, carrying only the still-first-miss tenant", async () => {
    const store = createFakeStore({ "tenant-a": 1, "tenant-b": 0 });

    const decision = await decideCutoverOutcome(store, dirtyWindow(["tenant-a", "tenant-b"]));

    expect(decision.outcome).toBe("aborted");
    expect(decision.tenantsFailing).toEqual(["tenant-b"]);
    // tenant-a is quarantined THIS run even though the overall outcome is an abort, not swept
    // through as if it had reconciled cleanly.
    expect(decision.quarantinedTenantIds).toEqual(["tenant-a"]);
    expect(store.state.get("tenant-a")?.quarantined).toBe(true);
    expect(store.state.get("tenant-b")?.quarantined).toBe(false);
  });

  it("first-invocation failure with nobody yet at a second miss aborts and quarantines nobody prematurely", async () => {
    const store = createFakeStore();

    const decision = await decideCutoverOutcome(store, dirtyWindow(["tenant-a", "tenant-b"]));

    expect(decision.outcome).toBe("aborted");
    expect(decision.tenantsFailing).toEqual(["tenant-a", "tenant-b"]);
    expect(decision.quarantinedTenantIds).toEqual([]);
  });

  it("all-remaining-tenants-newly-quarantined-this-run (none left at exactly 1) completes rather than aborting", async () => {
    const store = createFakeStore({ "tenant-a": 1, "tenant-b": 1 });

    const decision = await decideCutoverOutcome(store, dirtyWindow(["tenant-a", "tenant-b"]));

    expect(decision.outcome).toBe("completed");
    expect(decision.quarantinedTenantIds).toEqual(["tenant-a", "tenant-b"]);
    expect(decision.tenantsFailing).toEqual([]);
  });
});

// -------------------------------------------------------------------------------------------
// runCutover — the full state machine, every collaborator faked at its port.
// -------------------------------------------------------------------------------------------

describe("runCutover", () => {
  function baseDeps(overrides: Partial<Parameters<typeof runCutover>[0]> = {}) {
    const calls: string[] = [];
    const marker = createFakeMarker(null);
    const checkExecutor = fakeCheckExecutor({
      topologyRows: [{ client_addr: "10.0.0.5", application_name: "apps-server" }],
      writeAccessRowsByTable: {},
    });
    const store = createFakeStore();
    const deps: Parameters<typeof runCutover>[0] = {
      tenantIds: ["tenant-a"],
      operator: "andy.beak",
      appServerDbRole: "knowhow_app",
      marker,
      markerStaleThresholdMs: STALE_THRESHOLD_MS,
      checkExecutor,
      stopContainer: vi.fn(async () => {
        calls.push("stop");
      }),
      startContainer: vi.fn(async () => {
        calls.push("start");
      }),
      runDeltaSyncWindow: vi.fn(async (): Promise<DeltaSyncWindowResult> => ({
        clean: true,
        stillFailing: [],
        pollsRun: 1,
      })),
      tenantStatusStore: store,
      ...overrides,
    };
    return { deps, calls, marker, store };
  }

  it("topology check failure: never stops the container, deletes the marker, returns exitCode 1", async () => {
    const { deps, calls, marker } = baseDeps({
      checkExecutor: fakeCheckExecutor({
        topologyRows: [
          { client_addr: "a", application_name: "apps-server" },
          { client_addr: "b", application_name: "apps-server" },
        ],
      }),
    });

    const result = await runCutover(deps);

    expect(result.outcome).toBe("topology_check_failed");
    expect(result.exitCode).toBe(1);
    expect(calls).toEqual([]); // stopContainer/startContainer never called
    expect(marker.deleteCalls).toBe(1);
  });

  it("sole-writer check failure: never stops the container, deletes the marker, reports the violating roles", async () => {
    const { deps, calls, marker } = baseDeps({
      checkExecutor: fakeCheckExecutor({
        topologyRows: [{ client_addr: "a", application_name: "apps-server" }],
        writeAccessRowsByTable: {
          "accounts.oidc_config": [{ role: "rogue", direct: true, transitive: false }],
        },
      }),
    });

    const result = await runCutover(deps);

    expect(result.outcome).toBe("write_access_check_failed");
    expect(result.exitCode).toBe(1);
    expect(result.violatingRoles).toEqual(["rogue"]);
    expect(calls).toEqual([]);
    expect(marker.deleteCalls).toBe(1);
  });

  it("concurrent invocation rejected: touches neither the container nor any check/table", async () => {
    const marker = createFakeMarker(60_000); // fresh, within the stale window
    const queryFn = vi.fn(async () => ({ rows: [] }));
    const { deps, calls } = baseDeps({ marker, checkExecutor: { query: queryFn } });

    const result = await runCutover(deps);

    expect(result.outcome).toBe("concurrent_invocation_rejected");
    expect(result.exitCode).toBe(3);
    expect(calls).toEqual([]);
    expect(queryFn).not.toHaveBeenCalled();
    expect(marker.deleteCalls).toBe(0);
  });

  it("resumed marker logs the previous marker's age and proceeds normally", async () => {
    const previousAgeMs = STALE_THRESHOLD_MS + 60_000;
    const marker = createFakeMarker(previousAgeMs);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const { deps } = baseDeps({ marker });
      const result = await runCutover(deps);
      expect(result.outcome).toBe("completed");
      const events = logSpy.mock.calls.map(([line]) => JSON.parse(line as string));
      const resumed = events.find((e) => e.event === "cutover_resumed_after_interruption");
      expect(resumed).toMatchObject({ previousMarkerAgeMs: previousAgeMs });
    } finally {
      logSpy.mockRestore();
    }
  });

  it("successful cutover: stops then starts the container, THEN deletes the marker, in that order", async () => {
    const { deps, calls, marker } = baseDeps();

    const result = await runCutover(deps);

    expect(result.outcome).toBe("completed");
    expect(result.exitCode).toBe(0);
    expect(calls).toEqual(["stop", "start"]);
    expect(marker.deleteCalls).toBe(1);
  });

  it("cutover_completed's payload includes tenants quarantined this same run", async () => {
    const { deps } = baseDeps({
      runDeltaSyncWindow: vi.fn(async (): Promise<DeltaSyncWindowResult> => ({
        clean: false,
        stillFailing: ["tenant-a"],
        pollsRun: 30,
      })),
      tenantStatusStore: createFakeStore({ "tenant-a": 1 }), // about to hit its 2nd cumulative miss
    });

    const result = await runCutover(deps);

    expect(result.outcome).toBe("completed");
    expect(result.quarantinedTenantIds).toEqual(["tenant-a"]);
  });

  it("aborted cutover: still stops then starts the container (restart on old code), then deletes the marker", async () => {
    const { deps, calls, marker } = baseDeps({
      runDeltaSyncWindow: vi.fn(async (): Promise<DeltaSyncWindowResult> => ({
        clean: false,
        stillFailing: ["tenant-a"],
        pollsRun: 30,
      })),
    });

    const result = await runCutover(deps);

    expect(result.outcome).toBe("aborted");
    expect(result.exitCode).toBe(1);
    expect(result.tenantsFailing).toEqual(["tenant-a"]);
    expect(calls).toEqual(["stop", "start"]);
    expect(marker.deleteCalls).toBe(1);
  });

  it("does NOT delete the marker if startContainer throws on the success (completed) path", async () => {
    const { deps, marker } = baseDeps({
      startContainer: vi.fn(async () => {
        throw new Error("docker compose up failed");
      }),
    });

    await expect(runCutover(deps)).rejects.toThrow("docker compose up failed");
    expect(marker.deleteCalls).toBe(0);
  });

  it("does NOT delete the marker if startContainer throws on the abort (restart) path", async () => {
    const { deps, marker } = baseDeps({
      runDeltaSyncWindow: vi.fn(async (): Promise<DeltaSyncWindowResult> => ({
        clean: false,
        stillFailing: ["tenant-a"],
        pollsRun: 30,
      })),
      startContainer: vi.fn(async () => {
        throw new Error("docker compose up failed");
      }),
    });

    await expect(runCutover(deps)).rejects.toThrow("docker compose up failed");
    expect(marker.deleteCalls).toBe(0);
  });

  it("does NOT stop the container (or touch the marker beyond the initial claim) if stopContainer itself throws", async () => {
    const { deps, marker } = baseDeps({
      stopContainer: vi.fn(async () => {
        throw new Error("docker compose stop failed");
      }),
    });

    await expect(runCutover(deps)).rejects.toThrow("docker compose stop failed");
    // The marker was claimed (deleteCalls counts explicit deletes, not creation) but never
    // deleted — left in place as the crash-recovery signal for the next invocation.
    expect(marker.deleteCalls).toBe(0);
  });
});

// -------------------------------------------------------------------------------------------
// Env loaders
// -------------------------------------------------------------------------------------------

describe("env loaders", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("loadReconcileTimeoutMsFromEnv defaults to 15 minutes", () => {
    vi.stubEnv("TIER1_CUTOVER_RECONCILE_TIMEOUT_MINUTES", undefined);
    expect(loadReconcileTimeoutMsFromEnv()).toBe(15 * 60_000);
  });

  it("loadReconcileTimeoutMsFromEnv reads a custom value", () => {
    vi.stubEnv("TIER1_CUTOVER_RECONCILE_TIMEOUT_MINUTES", "5");
    expect(loadReconcileTimeoutMsFromEnv()).toBe(5 * 60_000);
  });

  it("loadReconcileTimeoutMsFromEnv rejects a non-positive value", () => {
    vi.stubEnv("TIER1_CUTOVER_RECONCILE_TIMEOUT_MINUTES", "0");
    expect(() => loadReconcileTimeoutMsFromEnv()).toThrow(/must be a positive number/);
  });

  it("loadReconcilePollIntervalMsFromEnv defaults to 30 seconds", () => {
    vi.stubEnv("TIER1_CUTOVER_RECONCILE_RETRY_INTERVAL_SECONDS", undefined);
    expect(loadReconcilePollIntervalMsFromEnv()).toBe(30 * 1000);
  });

  it("loadReconcilePollIntervalMsFromEnv rejects a non-numeric value", () => {
    vi.stubEnv("TIER1_CUTOVER_RECONCILE_RETRY_INTERVAL_SECONDS", "not-a-number");
    expect(() => loadReconcilePollIntervalMsFromEnv()).toThrow(/must be a positive number/);
  });

  it("loadAppServerDbRoleFromEnv requires TIER1_CUTOVER_APP_SERVER_DB_ROLE", () => {
    vi.stubEnv("TIER1_CUTOVER_APP_SERVER_DB_ROLE", undefined);
    expect(() => loadAppServerDbRoleFromEnv()).toThrow(/TIER1_CUTOVER_APP_SERVER_DB_ROLE is required/);
  });

  it("loadAppServerDbRoleFromEnv returns the configured role", () => {
    vi.stubEnv("TIER1_CUTOVER_APP_SERVER_DB_ROLE", "knowhow_app");
    expect(loadAppServerDbRoleFromEnv()).toBe("knowhow_app");
  });

  it("loadMarkerPathFromEnv defaults to /etc/knowhow/cutover_in_progress", () => {
    vi.stubEnv("TIER1_CUTOVER_MARKER_PATH", undefined);
    expect(loadMarkerPathFromEnv()).toBe("/etc/knowhow/cutover_in_progress");
  });

  it("loadMarkerPathFromEnv reads a custom path", () => {
    vi.stubEnv("TIER1_CUTOVER_MARKER_PATH", "/tmp/custom-marker");
    expect(loadMarkerPathFromEnv()).toBe("/tmp/custom-marker");
  });
});
