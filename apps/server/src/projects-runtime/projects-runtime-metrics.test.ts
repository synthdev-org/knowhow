import type { Meter } from "@opentelemetry/api";
import { describe, expect, it, vi } from "vitest";

import { createProjectPolicyLookupFailureRecorder, createProjectsMetrics, createProjectsRuntimeMetrics } from "./projects-runtime-metrics.js";

describe("createProjectsRuntimeMetrics", () => {
  it("records the active-source gauge and counts refresh failures under the plan's names", () => {
    const record = vi.fn();
    const add = vi.fn();
    const meter = { createGauge: vi.fn(() => ({ record })), createCounter: vi.fn(() => ({ add })) } as unknown as Meter;
    const m = createProjectsRuntimeMetrics(meter);
    m.activeSources(3);
    m.refreshFailed();
    expect(meter.createGauge).toHaveBeenCalledWith("projects_runtime_active_sources", expect.anything());
    expect(meter.createCounter).toHaveBeenCalledWith("projects_instance_source_refresh_failures_total", expect.anything());
    expect(record).toHaveBeenCalledWith(3);
    expect(add).toHaveBeenCalledWith(1);
  });

  it("counts created projects and rejected sources by bounded reason", () => {
    const add = vi.fn();
    const meter = { createCounter: vi.fn(() => ({ add })) } as unknown as Meter;
    const m = createProjectsMetrics(meter);
    m.projectCreated();
    m.sourceRejected("outside_roots");
    expect(add).toHaveBeenCalledWith(1);
    expect(add).toHaveBeenCalledWith(1, { reason: "outside_roots" });
  });

  it("counts deleted projects by purged flag and purged documents", () => {
    const names: string[] = [];
    const add = vi.fn();
    const meter = { createCounter: vi.fn((name: string) => (names.push(name), { add })) } as unknown as Meter;
    const m = createProjectsMetrics(meter);
    m.projectDeleted(true);
    m.purgedDocuments(7);
    expect(names).toEqual(expect.arrayContaining(["projects_deleted_total", "projects_purge_documents_total"]));
    expect(add).toHaveBeenCalledWith(1, { purged: true });
    expect(add).toHaveBeenCalledWith(7);
  });
});

describe("createProjectPolicyLookupFailureRecorder", () => {
  it("counts under projects_policy_lookup_failures_total", () => {
    const add = vi.fn();
    const meter = { createCounter: vi.fn(() => ({ add })) } as unknown as Meter;
    createProjectPolicyLookupFailureRecorder(meter)();
    expect(meter.createCounter).toHaveBeenCalledWith("projects_policy_lookup_failures_total", expect.anything());
    expect(add).toHaveBeenCalledWith(1);
  });
});
