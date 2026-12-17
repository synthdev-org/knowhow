// Cascade bugs jsdom cannot see: tone backgrounds overridden by the neutral one, the switch drawn as a
// native checkbox, and the "last synced" timestamp wrapping onto several lines.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";

import { ConnectorsScreen } from "./ConnectorsScreen";
import "../../styles.css";

beforeEach(() => page.viewport(1148, 800));
afterEach(cleanup);

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const base = { connectorInstance: "local", cursor: "c", lastSweepAt: null, quarantined: false, consecutiveFailures: 0, lastIncrementalAt: "2026-12-17T12:11:00.000Z" };
const rows = [
  { ...base, containerKey: "a", status: "healthy", lastError: null },
  { ...base, containerKey: "b", status: "recent_error", lastError: "boom" },
  { ...base, containerKey: "c", status: "quarantined", quarantined: true, lastError: "auth" },
  { ...base, containerKey: "d", status: "never_synced", cursor: null, lastIncrementalAt: null, lastError: null },
];

async function renderScreen() {
  const fetchImpl = async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/session")) return json({ userId: "u", tenantId: "t", role: "admin" });
    if (url.includes("webhook-health")) return json({ webhookHealth: [] });
    return json({ connectorHealth: rows });
  };
  render(
    <div data-ds="knowhow">
      <ConnectorsScreen apiDeps={{ fetchImpl }} />
    </div>,
  );
  await screen.findByText("Healthy");
}

/** Rendered lines of text in `el`: distinct tops of its text's client rects. */
function lineCount(el: HTMLElement): number {
  const range = document.createRange();
  range.selectNodeContents(el);
  return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
}

const background = (label: string) => getComputedStyle(screen.getByText(label)).backgroundColor;

describe("connectors screen, real CSS", () => {
  it("gives each status its own background instead of the neutral surface", async () => {
    await renderScreen();

    const colours = ["Healthy", "Recent error", "Quarantined", "Never synced"].map(background);

    expect(new Set(colours).size).toBe(4);
  });

  it("draws the filter switch as a custom control, not the browser's native checkbox", async () => {
    await renderScreen();

    expect(getComputedStyle(screen.getByRole("switch")).appearance).toBe("none");
  });

  it("keeps a timestamp on one line", async () => {
    await renderScreen();

    expect(lineCount(screen.getAllByText(/Dec 17, 2026/)[0]!)).toBe(1);
  });

  it("keeps a status pill on one line", async () => {
    await renderScreen();

    expect(lineCount(screen.getByText("Recent error"))).toBe(1);
  });
});
