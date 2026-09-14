// Unit coverage for tools/managed-alert-check.ts's log-pattern-matching and
// reachability-classification logic (platform/docs/plans/plan-knowhow-
// phase-3.md, Phase 4, "'Structured log is the alerting hook,' stated
// honestly"). Per docs/rules/rule-testing.md rule 1 ("New logic requires a
// unit test in the same change. No exceptions for 'small' functions with a
// branch or invariant") — this is new, deliberately small logic, but it is
// still branchy (per-event matching, reachable/unreachable classification)
// and does not ship as prose-only.
//
// Only the pure functions are exercised here (findPagingLogMatches,
// describeUnreachableAlert, checkReachability with an injected fake fetch).
// main()'s own `docker compose logs`/real-network-fetch wiring is
// deliberately NOT unit-tested — it has no branching logic of its own
// beyond "call the pure functions above and report their results", and
// exercising the real `docker compose`/network calls would make this a
// system test, not a unit test (docs/rules/rule-testing.md's pyramid: "Unit
// tests are the default and the majority ... with ports faked/mocked at the
// boundary").
import { describe, expect, it } from "vitest";

import {
  checkReachability,
  describeUnreachableAlert,
  findPagingLogMatches,
  NON_PAGING_LOG_EVENTS,
  PAGING_LOG_EVENTS,
} from "./managed-alert-check.js";

describe("findPagingLogMatches", () => {
  it("detects each of the four paging-worthy cutover events independently", () => {
    for (const event of PAGING_LOG_EVENTS) {
      const line = `2026-09-09T00:00:00.000Z ${event} { tenantId: 'abc' }`;
      const matches = findPagingLogMatches([line]);
      expect(matches).toEqual([{ event, detail: line }]);
    }
  });

  it("returns one match per matching line across a realistic multi-line log tail", () => {
    const lines = [
      "2026-09-09T00:00:00.000Z boot: server listening on 3630",
      "2026-09-09T00:01:00.000Z cutover_started {}",
      "2026-09-09T00:01:30.000Z cutover_reconciliation_attempt { poll: 1, tenantsRemaining: 3 }",
      "2026-09-09T00:16:30.000Z cutover_aborted { tenantsFailing: [ 'tenant-a' ] }",
    ];
    expect(findPagingLogMatches(lines)).toEqual([
      { event: "cutover_aborted", detail: lines[3] },
    ]);
  });

  it("does NOT fire on cutover_resumed_after_interruption, which the plan states is non-paging", () => {
    expect(NON_PAGING_LOG_EVENTS).toContain("cutover_resumed_after_interruption");
    const line = "2026-09-09T00:00:00.000Z cutover_resumed_after_interruption { previousMarkerAge: 42 }";
    expect(findPagingLogMatches([line])).toEqual([]);
  });

  it("does NOT fire on cutover_concurrent_invocation_rejected, which the plan states is non-paging", () => {
    expect(NON_PAGING_LOG_EVENTS).toContain("cutover_concurrent_invocation_rejected");
    const line = "2026-09-09T00:00:00.000Z cutover_concurrent_invocation_rejected {}";
    expect(findPagingLogMatches([line])).toEqual([]);
  });

  it("returns no matches for a clean log tail with no events at all", () => {
    const lines = [
      "2026-09-09T00:00:00.000Z boot: server listening on 3630",
      "2026-09-09T00:05:00.000Z licensing: weekly refresh cycle completed",
    ];
    expect(findPagingLogMatches(lines)).toEqual([]);
  });

  it("does not fire on a longer token that merely contains a paging event as a substring", () => {
    // Regression guard for the word-boundary matching itself: a bare
    // substring match would false-positive here, which would make the
    // script fire on log lines that are not actually the named event.
    const line = "2026-09-09T00:00:00.000Z cutover_aborted_and_resumed_by_operator { note: 'manual test line' }";
    expect(findPagingLogMatches([line])).toEqual([]);
  });

  it("returns an empty array for an empty log tail", () => {
    expect(findPagingLogMatches([])).toEqual([]);
  });
});

describe("describeUnreachableAlert", () => {
  it("returns null when the deployment is reachable", () => {
    expect(describeUnreachableAlert({ reachable: true, detail: "http://127.0.0.1:3630/health responded with HTTP 200" })).toBeNull();
  });

  it("returns a deployment_unreachable alert when the deployment is not reachable", () => {
    const result = describeUnreachableAlert({
      reachable: false,
      detail: "http://127.0.0.1:3630/health unreachable: fetch failed",
    });
    expect(result).toEqual({
      event: "deployment_unreachable",
      detail: "http://127.0.0.1:3630/health unreachable: fetch failed",
    });
  });
});

describe("checkReachability", () => {
  it("reports reachable for a 200 response", async () => {
    const fakeFetch = (async () => new Response(null, { status: 200 })) as typeof fetch;
    const result = await checkReachability("http://127.0.0.1:3630/health", 1000, fakeFetch);
    expect(result.reachable).toBe(true);
  });

  it("reports NOT reachable for a non-2xx response, simulating a degraded deployment", async () => {
    const fakeFetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
    const result = await checkReachability("http://127.0.0.1:3630/health", 1000, fakeFetch);
    expect(result.reachable).toBe(false);
    expect(result.detail).toContain("503");
  });

  it("reports NOT reachable when the fetch itself fails, simulating a fully unreachable/dead deployment", async () => {
    const fakeFetch = (async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:3630");
    }) as typeof fetch;
    const result = await checkReachability("http://127.0.0.1:3630/health", 1000, fakeFetch);
    expect(result.reachable).toBe(false);
    expect(result.detail).toContain("ECONNREFUSED");
  });
});
