// Confluence API page JSON -> SourceDocument mapping (spec-connectors.md
// "The four v1 connectors" table; plan-phase-3.md's confluence column).
// Pure function, no I/O — unit-tested directly against recorded page
// payloads.
//
// `SourceDocument` is imported from `@knowhow/connectors-runtime` (never
// redeclared — the same reuse-not-redeclare rule the SPI's own `DocumentFormat`
// re-export follows), since this module has a module-graph edge only to
// connectors-runtime, never to indexing directly.
import type { SourceDocument } from "@knowhow/connectors-runtime";

import { normalizeConfluenceStorageHtml } from "./normalize-html.js";

/** The subset of Confluence's `content/search` REST response shape this
 *  connector actually reads (`expand=body.storage,version,space`). Other
 *  fields the real API returns are ignored — this is deliberately narrow,
 *  not a full API client model. */
export interface ConfluencePageApiPayload {
  readonly id: string;
  readonly type: string;
  /** `'current' | 'trashed' | ...` — only these two are meaningful here;
   *  anything else is treated as neither an upsert nor a delete by the
   *  caller (`confluence-connector.ts`). */
  readonly status: string;
  readonly title?: string | null;
  readonly space?: { readonly key: string } | null;
  /** The SPECIFIC VERSION's metadata — `when` is that version's created-at
   *  timestamp, which becomes `assertedAt` (spec-connectors.md: "asserted_at
   *  = page version created-at", never `now()`, never the page's original
   *  creation date). */
  readonly version: {
    readonly number: number;
    readonly when: string;
  };
  readonly body?: {
    readonly storage?: {
      readonly value: string;
    } | null;
  } | null;
  readonly _links?: {
    readonly webui?: string;
  } | null;
}

export function mapConfluencePageToSourceDocument(page: ConfluencePageApiPayload, baseUrl: string): SourceDocument {
  const storageHtml = page.body?.storage?.value ?? "";

  return {
    // BARE page id — the runtime instance-qualifies it before it reaches
    // indexing/ (spec-connectors.md "Instance-scoped document identity").
    sourceId: page.id,
    sourceUrl: page._links?.webui ? `${baseUrl}${page._links.webui}` : null,
    title: page.title ?? null,
    content: normalizeConfluenceStorageHtml(storageHtml),
    format: "html",
    assertedAt: page.version.when,
    metadata: {
      spaceKey: page.space?.key ?? null,
      versionNumber: page.version.number,
    },
  };
}
