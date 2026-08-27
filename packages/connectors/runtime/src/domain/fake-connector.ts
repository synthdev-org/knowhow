// The scriptable FakeConnector half of the freeze-#3 handoff artifact
// (docs/plans/plan-phase-3.md "The fake-connector contract harness";
// spec-connectors.md "Deletion correctness" + SPI section). Together with
// `conformance-suite.ts` (the reusable conformance-suite half, one codebase,
// two roles per the plan), this is what the runtime's own unit tests drive
// AND what every future connector plugin codes its own conformance tests
// against — the executable form of the `Connector` SPI's contract.
//
// Design: each of `fetchChanges`/`fetchAll` is scripted as an ORDERED chain
// of pages, keyed internally by the REQUEST CURSOR that should produce them
// (`null` for "start from scratch"/page 1, then each page's own returned
// `cursor` for the page that follows it). This is deliberately NOT a
// call-count-based replay: keying on the request cursor makes
// cursor-resume a first-class, directly-testable property rather than an
// accident of invocation order — calling `fetchChanges({ cursor: pageTwo's
// persisted cursor, ... })` on a BRAND NEW `FakeConnector` instance
// genuinely resumes from that page, exactly as a real connector must
// (spec-connectors.md "Cursor opacity": "must tolerate receiving null
// (re-sync from scratch)"), and calling with `cursor: null` always replays
// the same first page regardless of how much progress a previous instance
// made — the "reaches the same terminal state" idempotence the
// cursor-resume scenario requires.

import type { ConnectorError } from "./connector-error.js";
import type { Connector, ConnectorDescriptor, FetchRequest, FetchResponse, SyncEvent } from "./spi.js";

export interface ScriptedPage {
  readonly events: SyncEvent[];
  readonly cursor: string;
  readonly hasMore: boolean;
}

export type ScriptedStep = ScriptedPage | { readonly throws: ConnectorError };

export interface FakeConnectorOptions {
  readonly descriptor: ConnectorDescriptor;
  /** Ordered `fetchChanges` script, chained by cursor (see module doc). Omit
   *  or leave empty if this fake is never driven through `fetchChanges`. */
  readonly fetchChanges?: ScriptedStep[];
  /** Ordered `fetchAll` script, same chaining rule, independent of
   *  `fetchChanges`'s script. */
  readonly fetchAll?: ScriptedStep[];
}

export class FakeConnector implements Connector {
  readonly descriptor: ConnectorDescriptor;
  private readonly fetchChangesByRequestCursor: ReadonlyMap<string | null, ScriptedStep>;
  private readonly fetchAllByRequestCursor: ReadonlyMap<string | null, ScriptedStep>;

  constructor(opts: FakeConnectorOptions) {
    this.descriptor = opts.descriptor;
    this.fetchChangesByRequestCursor = buildCursorScript(opts.fetchChanges ?? []);
    this.fetchAllByRequestCursor = buildCursorScript(opts.fetchAll ?? []);
  }

  fetchChanges(req: FetchRequest): Promise<FetchResponse> {
    return replay(this.fetchChangesByRequestCursor, req, "fetchChanges");
  }

  fetchAll(req: FetchRequest): Promise<FetchResponse> {
    return replay(this.fetchAllByRequestCursor, req, "fetchAll");
  }
}

function buildCursorScript(steps: ScriptedStep[]): ReadonlyMap<string | null, ScriptedStep> {
  const script = new Map<string | null, ScriptedStep>();
  let requestCursor: string | null = null;

  for (const step of steps) {
    if (script.has(requestCursor)) {
      throw new Error(
        `FakeConnector: duplicate scripted step for request cursor ${JSON.stringify(requestCursor)} — ` +
          "each chained page must produce a distinct next cursor",
      );
    }
    script.set(requestCursor, step);
    // A thrown step has no page cursor to chain from; the next scripted
    // step (if any) is only reachable by a fresh request at the SAME
    // cursor (e.g. a retry) — scripting a step after a throw without an
    // intervening real page is almost certainly a fixture mistake, but we
    // don't forbid it outright since a retry-then-succeed script is
    // legitimate (same key, so it would trip the duplicate-key check
    // above instead — which is the right signal).
    requestCursor = "throws" in step ? requestCursor : step.cursor;
  }

  return script;
}

async function replay(
  script: ReadonlyMap<string | null, ScriptedStep>,
  req: FetchRequest,
  method: "fetchChanges" | "fetchAll",
): Promise<FetchResponse> {
  const step = script.get(req.cursor);
  if (!step) {
    throw new Error(
      `FakeConnector.${method}: no scripted response for request cursor ${JSON.stringify(req.cursor)} ` +
        `(container=${req.containerKey})`,
    );
  }
  if ("throws" in step) {
    throw step.throws;
  }
  return { events: step.events, cursor: step.cursor, hasMore: step.hasMore };
}
