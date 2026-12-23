import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ATTENTION_ICON, StatusIcon, type StatusIconKind } from "./status-icon.js";

describe("StatusIcon", () => {
  it.each<StatusIconKind>(["error", "warning", "lock"])("renders a decorative svg with a path for %s", (kind) => {
    const { container } = render(<StatusIcon kind={kind} />);
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(svg?.querySelector("path")?.getAttribute("d")).toBeTruthy();
  });

  it("draws a distinct shape per kind so status never rides on colour alone", () => {
    const paths = (["error", "warning", "lock"] as const).map((kind) => render(<StatusIcon kind={kind} />).container.querySelector("path")?.getAttribute("d"));
    expect(new Set(paths).size).toBe(3);
  });

  it("maps every attention kind to a valid icon", () => {
    expect(ATTENTION_ICON).toEqual({ quarantined: "lock", failed_run: "error", completed_with_errors: "warning" });
  });
});
