// Unit coverage for `confluence-page-handlers.ts`'s pure `mapUseCaseError`
// branch logic (rule-testing.md rule 1: "New logic requires a unit test in
// the same change" / rule 9: edge-case coverage belongs at the cheapest
// layer). `confluence-page-handlers.integration.test.ts` already exercises
// the route end-to-end over a real TCP socket, but none of its fixtures
// ever throw `MalformedDocumentStatusCursorError` — only the real Postgres
// cursor decoder in `pg-document-status-store.ts` can produce one — so that
// branch was previously untested at every layer (code-review finding).
import { describe, expect, it } from "vitest";

import { DocumentStatusLimitExceededError, MalformedDocumentStatusCursorError } from "@knowhow/connectors-runtime";

import { ForbiddenError } from "../../domain/errors.js";
import { mapUseCaseError } from "./confluence-page-handlers.js";

describe("mapUseCaseError", () => {
  it("maps ForbiddenError to 403", () => {
    expect(mapUseCaseError(new ForbiddenError("read", "ConnectorHealth"))).toEqual({
      status: 403,
      body: { error: "forbidden" },
    });
  });

  it("maps DocumentStatusLimitExceededError to 400 with field 'limit'", () => {
    expect(mapUseCaseError(new DocumentStatusLimitExceededError(500))).toEqual({
      status: 400,
      body: { error: "invalid_argument", field: "limit" },
    });
  });

  it("maps MalformedDocumentStatusCursorError to 400 with field 'cursor'", () => {
    expect(mapUseCaseError(new MalformedDocumentStatusCursorError("not-base64"))).toEqual({
      status: 400,
      body: { error: "invalid_argument", field: "cursor" },
    });
  });

  it("maps any other error (e.g. a GetDocumentSummaries failure) to 503", () => {
    expect(mapUseCaseError(new Error("indexing/ unavailable"))).toEqual({
      status: 503,
      body: { error: "unavailable" },
    });
  });
});
