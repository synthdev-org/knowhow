// Unit coverage (rule-testing.md rule 1) for `buildManifestExtractionResponse` — split out of
// `code-analysis-worker-thread.ts` (code-review fix, 2026-09-28) specifically so this
// dispatch-branch-plus-error-wrapping logic is directly testable without importing that file,
// which throws at module-import time outside a real `worker_threads` Worker.

import { describe, expect, it, vi } from "vitest";

import { buildManifestExtractionResponse, type ExtractManifestMessage } from "./manifest-extraction-response.js";

function message(content: string): ExtractManifestMessage {
  return { type: "extract-manifest", manifestKind: "setup.py", content, timeoutMicros: 5_000_000 };
}

describe("buildManifestExtractionResponse", () => {
  it("returns a manifest-result with the extracted package name for a well-formed setup.py", () => {
    const response = buildManifestExtractionResponse(message('setup(name="acme-pricing", version="1.0.0")'));
    expect(response).toEqual({ type: "manifest-result", packageName: "acme-pricing" });
  });

  it("returns a manifest-result with packageName: null when no name is found — never guessed", () => {
    const response = buildManifestExtractionResponse(message("setup(version=\"1.0.0\")"));
    expect(response).toEqual({ type: "manifest-result", packageName: null });
  });

  it("converts an unanticipated exception from the extractor into a manifest-error response, never throwing", async () => {
    vi.resetModules();
    vi.doMock("@knowhow/code-analysis", () => ({
      extractSetupPyPackageName: () => {
        throw new Error("boom");
      },
    }));
    const { buildManifestExtractionResponse: buildWithMockedExtractor } = await import("./manifest-extraction-response.js");

    const response = buildWithMockedExtractor(message("setup(name=\"acme\")"));

    expect(response).toEqual({ type: "manifest-error", message: "boom" });
    vi.doUnmock("@knowhow/code-analysis");
    vi.resetModules();
  });

  it("converts a non-Error thrown value into a manifest-error response via String()", async () => {
    vi.resetModules();
    vi.doMock("@knowhow/code-analysis", () => ({
      extractSetupPyPackageName: () => {
        // eslint-disable-next-line @typescript-eslint/no-throw-literal
        throw "raw-string-thrown";
      },
    }));
    const { buildManifestExtractionResponse: buildWithMockedExtractor } = await import("./manifest-extraction-response.js");

    const response = buildWithMockedExtractor(message("setup(name=\"acme\")"));

    expect(response).toEqual({ type: "manifest-error", message: "raw-string-thrown" });
    vi.doUnmock("@knowhow/code-analysis");
    vi.resetModules();
  });
});
