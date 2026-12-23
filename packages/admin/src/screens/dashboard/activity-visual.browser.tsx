// Layout the jsdom tests cannot see: tiles render and "Running now" rows do not wrap at the 1148px viewport.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";

import { ActivityPanel } from "./ActivityPanel";
import "../../styles.css";

beforeEach(() => page.viewport(1148, 800));
afterEach(cleanup);

const body = {
  generatedAt: "2026-12-17T12:10:00.000Z",
  syncsInFlight: [
    { connectorInstance: "acme-confluence", containerKey: "ARCH", source: "confluence", mode: "incremental", cadence: "fetch", startedAt: "2026-12-17T12:07:05.000Z", pagesDeliveredThisRun: 1234, documentsDelivered: 412, documentsFailed: 0, lastProgressAt: "2026-12-17T12:09:55.000Z" },
    { connectorInstance: "acme-github", containerKey: "knowhow", source: "github", mode: "full", cadence: "sweep", startedAt: "2026-12-17T11:00:00.000Z", pagesDeliveredThisRun: 12, documentsDelivered: 30, documentsFailed: 0, lastProgressAt: "2026-12-17T11:01:00.000Z" },
  ],
  queries: { lastMinute: 7, lastHour: 100, errorsLastHour: 2, p50Ms: 40, p95Ms: 900 },
  indexing: { chunksLastHour: 321, chunksLast24h: 1000 },
  llm: { callsLastHour: 12, totalTokensLastHour: 5000, costLastHour: 1.5 },
};

async function renderPanel() {
  const fetchImpl = async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  render(
    <div data-ds="knowhow" style={{ maxWidth: "48rem" }}>
      <ActivityPanel apiDeps={{ fetchImpl }} />
    </div>,
  );
  await screen.findByText("acme-confluence / ARCH");
}

function lineCount(el: HTMLElement): number {
  const range = document.createRange();
  range.selectNodeContents(el);
  return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
}

describe("activity panel, real CSS", () => {
  it("renders every tile", async () => {
    await renderPanel();
    for (const label of ["Queries / min", "Query p95", "Query errors (1h)", "Chunks indexed (1h)", "LLM calls (1h)"]) {
      expect(screen.getByText(label).getBoundingClientRect().width).toBeGreaterThan(0);
    }
  });

  it("keeps each running-now row's cells on one line", async () => {
    await renderPanel();
    for (const text of ["acme-confluence / ARCH", "acme-github / knowhow", "2m 55s", "1h 10m", "1,234 pages", "incremental"]) {
      expect(lineCount(screen.getByText(text)), text).toBe(1);
    }
  });

  it("shows the last-activity line for each run", async () => {
    await renderPanel();
    expect(screen.getByText("Last activity 5s ago").getBoundingClientRect().width).toBeGreaterThan(0);
    expect(screen.getByText(/Stalled: no progress for 1h 9m/).getBoundingClientRect().width).toBeGreaterThan(0);
  });
});
