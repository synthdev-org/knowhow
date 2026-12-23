import type { Meter } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";

import { createAgeMirrorRetryRecorder } from "../age-mirror-observability.js";

describe("createAgeMirrorRetryRecorder", () => {
  it("counts each event under the result label", () => {
    const recorded: unknown[][] = [];
    const meter = { createCounter: (name: string) => ({ add: (v: number, a: object) => recorded.push([name, v, a]) }) } as unknown as Meter;
    const record = createAgeMirrorRetryRecorder(meter);
    record("retried");
    record("exhausted");
    expect(recorded).toEqual([
      ["indexing_age_mirror_retries_total", 1, { result: "retried" }],
      ["indexing_age_mirror_retries_total", 1, { result: "exhausted" }],
    ]);
  });
});
