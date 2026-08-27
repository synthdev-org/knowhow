import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AvatarGroup, AvatarGroupItem } from "./avatar-group";

// No JSX here on purpose: this file is picked up by the root vitest.config.ts's
// `packages/**/*.test.ts` include glob (not `.tsx`), so we use createElement
// directly rather than adding a jsx-in-.ts transform just for one test file.

describe("AvatarGroup", () => {
  it("renders a div with the base avatar-group classes by default", () => {
    const html = renderToStaticMarkup(createElement(AvatarGroup, null));

    expect(html.startsWith("<div")).toBe(true);
    expect(html).toContain("inline-flex");
    expect(html).toContain("items-center");
  });

  it("composes with AvatarGroupItem children, nesting the overlap markup inside the group", () => {
    const html = renderToStaticMarkup(
      createElement(
        AvatarGroup,
        null,
        createElement(AvatarGroupItem, null, "AB"),
        createElement(AvatarGroupItem, null, "CD")
      )
    );

    expect(html).toContain("inline-flex");
    expect(html).toContain("[margin-left:calc(-1_*_var(--ds-spacing-2xs))]");
    expect(html.indexOf("inline-flex")).toBeLessThan(html.indexOf("[margin-left"));
  });
});
