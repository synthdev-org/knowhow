import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Table, TableCell, TableCellHead, TableHead, TableRow } from "./table";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Table", () => {
  it("renders a div by default", () => {
    const html = renderToStaticMarkup(createElement(Table, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
  });

  it("composes head, row and cell parts inside Table", () => {
    const html = renderToStaticMarkup(
      createElement(
        Table,
        null,
        createElement(TableHead, null, createElement(TableCellHead, null, "Name")),
        createElement(TableRow, null, createElement(TableCell, null, "Value"))
      )
    );

    expect(html).toContain("Name");
    expect(html).toContain("Value");
  });

  describe("TableCellHead align", () => {
    it("applies the end alignment class", () => {
      const html = renderToStaticMarkup(createElement(TableCellHead, { align: "end" }, "Amount"));

      expect(html).toContain("text-right");
    });

    it("applies the center alignment class", () => {
      const html = renderToStaticMarkup(createElement(TableCellHead, { align: "center" }, "Status"));

      expect(html).toContain("text-center");
    });

    it("applies no extra alignment class when align is omitted", () => {
      const html = renderToStaticMarkup(createElement(TableCellHead, null, "Name"));

      expect(html).not.toContain("text-right");
      expect(html).not.toContain("text-center");
    });
  });

  describe("TableCell align", () => {
    it("applies the end alignment class", () => {
      const html = renderToStaticMarkup(createElement(TableCell, { align: "end" }, "42"));

      expect(html).toContain("text-right");
    });

    it("applies the center alignment class", () => {
      const html = renderToStaticMarkup(createElement(TableCell, { align: "center" }, "Active"));

      expect(html).toContain("text-center");
    });

    it("applies distinct alignment classes for end vs center on the same cell type", () => {
      const endHtml = renderToStaticMarkup(createElement(TableCell, { align: "end" }, "42"));
      const centerHtml = renderToStaticMarkup(createElement(TableCell, { align: "center" }, "Active"));

      expect(endHtml).not.toContain("text-center");
      expect(centerHtml).not.toContain("text-right");
    });
  });
});
