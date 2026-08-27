import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Avatar, AvatarImg } from "./avatar";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("Avatar", () => {
  it("renders a span with the base avatar classes by default", () => {
    const html = renderToStaticMarkup(createElement(Avatar, null, "AB"));

    expect(html.startsWith("<span")).toBe(true);
    expect(html).toContain("rounded-full");
    expect(html).toContain("inline-flex");
  });

  it("applies the sm size class", () => {
    const html = renderToStaticMarkup(createElement(Avatar, { size: "sm" }, "AB"));

    expect(html).toContain("[width:28px]");
    expect(html).not.toContain("[width:56px]");
  });

  it("applies the md size class", () => {
    const html = renderToStaticMarkup(createElement(Avatar, { size: "md" }, "AB"));

    expect(html).toContain("[width:40px]");
    expect(html).not.toContain("[width:28px]");
  });

  it("applies the lg size class, including the larger text size", () => {
    const html = renderToStaticMarkup(createElement(Avatar, { size: "lg" }, "AB"));

    expect(html).toContain("[width:56px]");
    expect(html).toContain("text-lg");
    expect(html).not.toContain("[width:28px]");
  });

  it("composes with AvatarImg as a child, nesting the image markup inside the avatar shell", () => {
    const html = renderToStaticMarkup(
      createElement(
        Avatar,
        { size: "lg" },
        createElement(AvatarImg, null, createElement("img", { src: "x.png", alt: "" }))
      )
    );

    // React's SSR renderer prepends a <link rel="preload"> hint before real markup
    // when it encounters an <img>, so we assert containment/order here rather than
    // startsWith (used in the other tests, which render no <img>).
    expect(html).toContain("<span");
    expect(html).toContain("[width:56px]");
    expect(html).toContain("[object-fit:cover]");
    expect(html).toContain("<img");
    expect(html.indexOf("<span")).toBeLessThan(html.indexOf("<img"));
  });
});
