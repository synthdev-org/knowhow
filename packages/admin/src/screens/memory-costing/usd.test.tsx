import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { usdToMicro } from "./usd";

it("known drift cases convert exactly", () => {
  expect(usdToMicro("19.99")).toBe(19_990_000);
  expect(usdToMicro(0.1 + 0.2)).toBe(300_000);
  expect(usdToMicro("0.000001")).toBe(1);
});

it("the costing screen has no raw colour or px values and no inline style attribute", () => {
  for (const f of ["MemoryCostingPanel.tsx", "MemoryCostingScreen.tsx"]) {
    const src = readFileSync(`src/screens/memory-costing/${f}`, "utf-8");
    expect(src, f).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(src, f).not.toMatch(/\d+(\.\d+)?px/);
    expect(src, f).not.toMatch(/\b(rgb|hsl)a?\(/);
    expect(src, f).not.toMatch(/style=\{\{[^}]*(color|background)\s*:\s*["'`]/);
  }
});
