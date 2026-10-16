import { describe, expect, it } from "vitest";

import { mapConfluencePageToSourceDocument, type ConfluencePageApiPayload } from "./map-page.js";

function page(overrides: Partial<ConfluencePageApiPayload> = {}): ConfluencePageApiPayload {
  return {
    id: "12345",
    type: "page",
    status: "current",
    title: "Architecture Overview",
    space: { key: "ARCH" },
    version: { number: 3, when: "2026-06-01T10:15:30.000Z" },
    body: { storage: { value: "<p>Hello</p>" } },
    _links: { webui: "/spaces/ARCH/pages/12345/Architecture+Overview" },
    ...overrides,
  };
}

describe("mapConfluencePageToSourceDocument", () => {
  it("carries the bare page id as sourceId (the runtime instance-qualifies it, not this connector)", () => {
    const result = mapConfluencePageToSourceDocument(page({ id: "999" }), "https://acme.atlassian.net/wiki");

    expect(result.sourceId).toBe("999");
  });

  it("derives assertedAt from the page VERSION's created-at timestamp, not now() or page creation date", () => {
    const result = mapConfluencePageToSourceDocument(
      page({ version: { number: 7, when: "2026-05-15T08:00:00.000Z" } }),
      "https://acme.atlassian.net/wiki",
    );

    expect(result.assertedAt).toBe("2026-05-15T08:00:00.000Z");
  });

  it("builds sourceUrl from the instance baseUrl plus the page's webui link", () => {
    const result = mapConfluencePageToSourceDocument(page(), "https://acme.atlassian.net/wiki");

    expect(result.sourceUrl).toBe("https://acme.atlassian.net/wiki/spaces/ARCH/pages/12345/Architecture+Overview");
  });

  it("returns a null sourceUrl when the API omits _links.webui", () => {
    const result = mapConfluencePageToSourceDocument(page({ _links: {} }), "https://acme.atlassian.net/wiki");

    expect(result.sourceUrl).toBeNull();
  });

  it("returns a null title when the API omits it", () => {
    const result = mapConfluencePageToSourceDocument(page({ title: null }), "https://acme.atlassian.net/wiki");

    expect(result.title).toBeNull();
  });

  it("always declares format 'html' (the handshake with indexing's Chunker)", () => {
    const result = mapConfluencePageToSourceDocument(page(), "https://acme.atlassian.net/wiki");

    expect(result.format).toBe("html");
  });

  it("normalizes the storage-format body through normalizeConfluenceStorageHtml", () => {
    const result = mapConfluencePageToSourceDocument(
      page({ body: { storage: { value: '<ac:structured-macro ac:name="toc" />text' } } }),
      "https://acme.atlassian.net/wiki",
    );

    expect(result.content).toBe("text");
  });

  it("carries the space key and version number in metadata, nothing load-bearing", () => {
    const result = mapConfluencePageToSourceDocument(
      page({ space: { key: "PRICING" }, version: { number: 4, when: "2026-06-01T10:15:30.000Z" } }),
      "https://acme.atlassian.net/wiki",
    );

    expect(result.metadata).toEqual({ spaceKey: "PRICING", versionNumber: 4 });
  });

  it("handles a missing body (e.g. a trashed page fetched only for its metadata) as empty content", () => {
    const result = mapConfluencePageToSourceDocument(page({ body: undefined }), "https://acme.atlassian.net/wiki");

    expect(result.content).toBe("");
  });

  it("handles a body present without a storage representation as empty content, without throwing", () => {
    const result = mapConfluencePageToSourceDocument(page({ body: {} }), "https://acme.atlassian.net/wiki");

    expect(result.content).toBe("");
  });

  it("returns a null sourceUrl when the API omits _links entirely, without throwing", () => {
    const result = mapConfluencePageToSourceDocument(page({ _links: undefined }), "https://acme.atlassian.net/wiki");

    expect(result.sourceUrl).toBeNull();
  });

  it("returns a null spaceKey in metadata when the API omits space entirely, without throwing", () => {
    const result = mapConfluencePageToSourceDocument(page({ space: undefined }), "https://acme.atlassian.net/wiki");

    expect(result.metadata).toEqual({ spaceKey: null, versionNumber: 3 });
  });
});

describe("mapConfluencePageToSourceDocument determinism (WS7 skip-unchanged)", () => {
  it("maps the same page twice to deep-equal title/sourceUrl/metadata", () => {
    const p = page();
    const a = mapConfluencePageToSourceDocument(p, "https://acme.atlassian.net/wiki");
    const b = mapConfluencePageToSourceDocument(structuredClone(p), "https://acme.atlassian.net/wiki");

    expect({ title: a.title, sourceUrl: a.sourceUrl, metadata: a.metadata }).toEqual({
      title: b.title,
      sourceUrl: b.sourceUrl,
      metadata: b.metadata,
    });
  });
});
