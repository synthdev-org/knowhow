import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Alert } from "./alert";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Alert", () => {
  it("renders a div with the base alert classes by default", () => {
    const html = renderToStaticMarkup(createElement(Alert, null, "This is a message."));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("rounded-md");
    expect(html).toContain("bg-surface");
  });

  it("applies the neutral tone class", () => {
    const html = renderToStaticMarkup(createElement(Alert, { tone: "neutral" }, "Message"));

    expect(html).toContain("text-foreground");
  });

  it("applies the accent tone classes", () => {
    const html = renderToStaticMarkup(createElement(Alert, { tone: "accent" }, "Message"));

    expect(html).toContain("text-accent");
    expect(html).toContain("border-accent");
  });

  it("applies the primary tone class", () => {
    const html = renderToStaticMarkup(createElement(Alert, { tone: "primary" }, "Message"));

    expect(html).toContain("text-primary");
    expect(html).not.toContain("text-accent");
  });

  it("applies the success tone class", () => {
    const html = renderToStaticMarkup(createElement(Alert, { tone: "success" }, "Message"));

    expect(html).toContain("text-success");
    expect(html).not.toContain("text-danger");
  });

  it("applies the warning tone class", () => {
    const html = renderToStaticMarkup(createElement(Alert, { tone: "warning" }, "Message"));

    expect(html).toContain("text-warning");
    expect(html).not.toContain("text-success");
  });

  it("applies the danger tone class", () => {
    const html = renderToStaticMarkup(createElement(Alert, { tone: "danger" }, "Message"));

    expect(html).toContain("text-danger");
    expect(html).not.toContain("text-warning");
  });

  it("applies the info tone class", () => {
    const html = renderToStaticMarkup(createElement(Alert, { tone: "info" }, "Message"));

    expect(html).toContain("text-info");
    expect(html).not.toContain("text-danger");
  });
});
