import { describe, expect, it } from "vitest";

import { NotionApiClient, Pacer } from "./notion-api-client.js";
import { fakeNotion } from "./notion-test-support.js";

function fakeTime() {
  let now = 1_000;
  return { now: () => now, sleep: async (ms: number) => void (now += ms) };
}

describe("NotionApiClient", () => {
  it("sends the token and pinned API version", async () => {
    const notion = fakeNotion({ "GET /v1/pages/x": { body: {} } });
    await new NotionApiClient("tok", new Pacer(fakeTime()), notion.fetch).request("/v1/pages/x");
    expect(notion.log[0]!.headers).toMatchObject({ Authorization: "Bearer tok", "Notion-Version": "2026-03-11" });
  });

  it("never exceeds 180 requests in any 60 seconds", async () => {
    const time = fakeTime();
    const notion = fakeNotion({ "GET /v1/pages/x": { body: {} } });
    const client = new NotionApiClient("tok", new Pacer(time), notion.fetch);
    const sent: number[] = [];
    for (let i = 0; i < 400; i++) {
      await client.request("/v1/pages/x");
      sent.push(time.now());
    }
    for (let i = 180; i < sent.length; i++) expect(sent[i]! - sent[i - 180]!).toBeGreaterThan(60_000);
  });

  it("reports an unreadable body as transient", async () => {
    const fetch = async () => new Response("<html>", { status: 200 });
    await expect(new NotionApiClient("tok", new Pacer(fakeTime()), fetch).request("/v1/pages/x")).rejects.toMatchObject({
      kind: "transient",
    });
  });
});
