import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Stepper, StepperButton, StepperValue } from "./stepper";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Stepper", () => {
  it("renders a div by default", () => {
    const html = renderToStaticMarkup(createElement(Stepper, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
  });

  it("composes button and value parts inside Stepper", () => {
    const html = renderToStaticMarkup(
      createElement(
        Stepper,
        null,
        createElement(StepperButton, null, "-"),
        createElement(StepperValue, null, "3"),
        createElement(StepperButton, null, "+")
      )
    );

    expect(html).toContain("3");
  });

  it("renders StepperButton as a real button element", () => {
    const html = renderToStaticMarkup(createElement(StepperButton, null, "+"));

    expect(html.startsWith("<button")).toBe(true);
    expect(html.endsWith("</button>")).toBe(true);
    expect(html).toContain('type="button"');
  });

  it("renders a real disabled attribute on StepperButton when passed", () => {
    const html = renderToStaticMarkup(createElement(StepperButton, { disabled: true }, "+"));

    expect(html).toContain("disabled");
  });
});
