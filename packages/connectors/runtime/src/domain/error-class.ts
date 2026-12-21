// The ONE place that decides whether a stored sync error is transient (expected to clear on a
// retry) or persistent (needs a person). Server-side so every client agrees.

export type ConnectorErrorClass = "transient" | "persistent";

// Apache AGE's concurrent-vertex-update family (the same errors indexing's AGE mirror retries).
const TRANSIENT_PATTERNS: readonly RegExp[] = [/Entity failed to be updated/i, /tuple concurrently updated/i];

/** `null` when there is no error to classify. Pass the RAW (unsanitized) message. */
export function classifyError(raw: string | null): ConnectorErrorClass | null {
  if (raw === null) {
    return null;
  }
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(raw)) ? "transient" : "persistent";
}
