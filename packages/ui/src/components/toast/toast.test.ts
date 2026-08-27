import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Toast, ToastTitle, ToastDescription } from "./toast";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Toast", () => {
  it("renders a div by default with the base surface classes", () => {
    const html = renderToStaticMarkup(createElement(Toast, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("bg-raised");
  });

  it("accepts the neutral tone without throwing and without adding a border override class", () => {
    const html = renderToStaticMarkup(createElement(Toast, { tone: "neutral" }));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).not.toContain("border-success");
    expect(html).not.toContain("border-warning");
    expect(html).not.toContain("border-danger");
    expect(html).not.toContain("border-info");
  });

  it("applies the success border class for the success tone", () => {
    const html = renderToStaticMarkup(createElement(Toast, { tone: "success" }));

    expect(html).toContain("border-success");
  });

  it("applies the warning border class for the warning tone", () => {
    const html = renderToStaticMarkup(createElement(Toast, { tone: "warning" }));

    expect(html).toContain("border-warning");
  });

  it("applies the danger border class for the danger tone", () => {
    const html = renderToStaticMarkup(createElement(Toast, { tone: "danger" }));

    expect(html).toContain("border-danger");
  });

  it("applies the info border class for the info tone", () => {
    const html = renderToStaticMarkup(createElement(Toast, { tone: "info" }));

    expect(html).toContain("border-info");
  });
});

describe("Toast composition", () => {
  it("renders title and description content together when composed with a tone", () => {
    const html = renderToStaticMarkup(
      createElement(
        Toast,
        { tone: "success" },
        createElement(ToastTitle, null, "Structural change approved"),
        createElement(ToastDescription, null, "3 pages merged, 2 redirects created."),
      ),
    );

    expect(html).toContain("Structural change approved");
    expect(html).toContain("3 pages merged, 2 redirects created.");
    expect(html).toContain("border-success");
  });
});
