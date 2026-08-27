import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Modal, ModalOverlay, ModalPanel, ModalHeader, ModalBody, ModalFooter } from "./modal";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Modal", () => {
  it("renders a div shell with the base classes by default", () => {
    const html = renderToStaticMarkup(createElement(Modal, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html.endsWith("</div>")).toBe(true);
    expect(html).toContain("[inset:0]");
  });

  it("renders overlay/panel/header/body/footer parts composed together inside the modal", () => {
    const html = renderToStaticMarkup(
      createElement(
        Modal,
        null,
        createElement(ModalOverlay, null),
        createElement(
          ModalPanel,
          null,
          createElement(ModalHeader, null, "Approve structural change?"),
          createElement(ModalBody, null, "This will merge 3 clusters into one page."),
          createElement(ModalFooter, null, "Cancel", "Approve"),
        ),
      ),
    );

    expect(html).toContain("bg-scrim");
    expect(html).toContain("Approve structural change?");
    expect(html).toContain("This will merge 3 clusters into one page.");
    expect(html).toContain("justify-end");
  });
});
