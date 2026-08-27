import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Steps, StepsConnector, StepsLabel, StepsMarker, StepsStep } from "./steps";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Steps", () => {
  it("renders a div by default", () => {
    const html = renderToStaticMarkup(createElement(Steps, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
  });

  describe("StepsStep state", () => {
    it("applies the done state class", () => {
      const html = renderToStaticMarkup(createElement(StepsStep, { state: "done" }, "Step 1"));

      expect(html).toContain("text-foreground");
    });

    it("applies the active state class", () => {
      const html = renderToStaticMarkup(createElement(StepsStep, { state: "active" }, "Step 2"));

      expect(html).toContain("text-primary");
    });

    it("applies the upcoming state class", () => {
      const html = renderToStaticMarkup(createElement(StepsStep, { state: "upcoming" }, "Step 3"));

      expect(html).toContain("text-faint");
    });
  });

  describe("StepsMarker state", () => {
    it("applies the done state classes", () => {
      const html = renderToStaticMarkup(createElement(StepsMarker, { state: "done" }, "1"));

      expect(html).toContain("border-foreground");
      expect(html).toContain("bg-foreground");
    });

    it("applies the active state classes", () => {
      const html = renderToStaticMarkup(createElement(StepsMarker, { state: "active" }, "2"));

      expect(html).toContain("border-primary");
      expect(html).toContain("text-primary");
    });

    it("applies no extra state class when state is omitted", () => {
      const html = renderToStaticMarkup(createElement(StepsMarker, null, "3"));

      expect(html).not.toContain("border-foreground");
      expect(html).not.toContain("border-primary");
    });

    // Regression: StepsMarkerProps.state previously only accepted
    // "done" | "active", omitting "upcoming" even though StepsStepProps.state
    // (and this component's own doc comment) says to mirror the same value
    // on both the step and its marker — a caller passing a shared "upcoming"
    // variable to both failed to typecheck on the marker.
    it("accepts state 'upcoming' (mirroring StepsStepProps) and renders identically to state omitted", () => {
      const html = renderToStaticMarkup(createElement(StepsMarker, { state: "upcoming" }, "3"));

      expect(html).not.toContain("border-foreground");
      expect(html).not.toContain("border-primary");
    });
  });

  it("composes a step and its marker with a mirrored state", () => {
    const html = renderToStaticMarkup(
      createElement(
        StepsStep,
        { state: "done" },
        createElement(StepsMarker, { state: "done" }, "1"),
        createElement(StepsLabel, null, "Details")
      )
    );

    expect(html).toContain("text-foreground");
    expect(html).toContain("bg-foreground");
    expect(html).toContain("Details");
  });

  it("renders a connector part", () => {
    const html = renderToStaticMarkup(createElement(StepsConnector, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("bg-border");
  });
});
