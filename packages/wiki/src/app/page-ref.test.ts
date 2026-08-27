import { describe, expect, it } from "vitest";

import type { PageRef, PageRecord } from "../domain/dtos.js";
import { describePageRef, pageMatchesRef, toPageRefString, wikiPageIdFromRef } from "./page-ref.js";

describe("toPageRefString", () => {
  it("prefixes the page id with wikipage:", () => {
    expect(toPageRefString("abc-123")).toBe("wikipage:abc-123");
  });

  it("prefixes an empty page id, producing just the bare prefix", () => {
    expect(toPageRefString("")).toBe("wikipage:");
  });
});

describe("pageMatchesRef", () => {
  const page: Pick<PageRecord, "id" | "slug"> = { id: "1", slug: "pricing-hub" };

  it("matches on slug when ref is a slug-form PageRef, ignoring id", () => {
    const ref: PageRef = { slug: "pricing-hub" };
    expect(pageMatchesRef(page, ref)).toBe(true);
  });

  it("does not match a different slug", () => {
    const ref: PageRef = { slug: "other-slug" };
    expect(pageMatchesRef(page, ref)).toBe(false);
  });

  it("matches on the durable ref form derived from the page id", () => {
    const ref: PageRef = { ref: "wikipage:1" };
    expect(pageMatchesRef(page, ref)).toBe(true);
  });

  it("does not match a durable ref for a different id", () => {
    const ref: PageRef = { ref: "wikipage:2" };
    expect(pageMatchesRef(page, ref)).toBe(false);
  });

  it("does not match a durable ref missing the wikipage: prefix even if the suffix equals the id", () => {
    const ref: PageRef = { ref: "1" };
    expect(pageMatchesRef(page, ref)).toBe(false);
  });

  it("prefers the slug branch when ref has a slug key, even for a page with an empty slug", () => {
    const emptySlugPage: Pick<PageRecord, "id" | "slug"> = { id: "1", slug: "" };
    const ref: PageRef = { slug: "" };
    expect(pageMatchesRef(emptySlugPage, ref)).toBe(true);
  });
});

describe("wikiPageIdFromRef", () => {
  it("strips the wikipage: prefix, inverting toPageRefString", () => {
    expect(wikiPageIdFromRef("wikipage:abc-123")).toBe("abc-123");
  });

  it("round-trips through toPageRefString for an arbitrary id", () => {
    expect(wikiPageIdFromRef(toPageRefString("some-uuid"))).toBe("some-uuid");
  });

  it("throws for a ref missing the wikipage: prefix", () => {
    expect(() => wikiPageIdFromRef("not-a-wikipage-ref")).toThrow(/not a wikipage ref/);
  });
});

describe("describePageRef", () => {
  it("formats a slug-form ref with a slug: label", () => {
    const ref: PageRef = { slug: "pricing-hub" };
    expect(describePageRef(ref)).toBe("slug:pricing-hub");
  });

  it("returns a ref-form ref verbatim, unlabeled", () => {
    const ref: PageRef = { ref: "wikipage:1" };
    expect(describePageRef(ref)).toBe("wikipage:1");
  });

  it("formats an empty slug as slug: with nothing after it", () => {
    const ref: PageRef = { slug: "" };
    expect(describePageRef(ref)).toBe("slug:");
  });
});
