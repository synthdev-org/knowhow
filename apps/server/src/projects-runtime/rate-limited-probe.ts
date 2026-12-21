// Bounds credential probes per tenant (Phase 8, R13): without it the add-source wizard is a port-scan/oracle for any admin
// session. Fixed window, in memory (one process; restart resets it, which only loosens the bound briefly). Over the limit
// answers "unreachable", the same generic outcome as a failed call, so the limit is not itself an oracle.

import type { ProbeOutcome, SourceProbe } from "@knowhow/projects";

export const DEFAULT_PROBES_PER_WINDOW = 20;
export const DEFAULT_PROBE_WINDOW_MS = 60_000;

export class RateLimitedSourceProbe implements SourceProbe {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly inner: SourceProbe,
    private readonly now: () => number,
    private readonly limit = DEFAULT_PROBES_PER_WINDOW,
    private readonly windowMs = DEFAULT_PROBE_WINDOW_MS,
  ) {}

  probe(request: Parameters<SourceProbe["probe"]>[0]): Promise<ProbeOutcome> {
    const t = this.now();
    let w = this.windows.get(request.tenantId);
    if (!w || t - w.start >= this.windowMs) {
      w = { start: t, count: 0 };
      this.windows.set(request.tenantId, w);
    }
    if (w.count >= this.limit) return Promise.resolve("unreachable");
    w.count++;
    return this.inner.probe(request);
  }
}
