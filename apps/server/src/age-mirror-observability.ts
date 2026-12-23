// OTel counter behind AgeGraphStore's mirror-retry callback. `exhausted` is the event that used to
// fail whole connector runs; a non-zero rate means the retry window is still too short.
import type { AgeMirrorRetryEvent } from "@knowhow/indexing";
import type { Meter } from "@opentelemetry/api";

// eslint-disable-next-line no-unused-vars -- parameter name in a type signature, not a variable
export function createAgeMirrorRetryRecorder(meter: Meter): (event: AgeMirrorRetryEvent) => void {
  const retries = meter.createCounter("indexing_age_mirror_retries_total", {
    description: "AGE graph-mirror concurrent-update retries: retried (contention) vs exhausted (error escaped the retry window).",
  });
  return (result) => {
    retries.add(1, { result });
  };
}
