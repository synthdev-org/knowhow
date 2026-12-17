import { describe, expect, it, vi } from "vitest";

import { capResponseBody } from "./cap-response-body.js";

describe("capResponseBody", () => {
  it("passes a body at the limit through, keeping the status", async () => {
    const capped = capResponseBody(new Response("12345", { status: 201 }), 5);
    expect(capped.status).toBe(201);
    await expect(capped.text()).resolves.toBe("12345");
  });

  it("returns a bodyless response as it is", () => {
    const response = new Response(null, { status: 204 });
    expect(capResponseBody(response, 5)).toBe(response);
  });

  it("fails the read of a body over the limit", async () => {
    await expect(capResponseBody(new Response("123456"), 5).text()).rejects.toThrow("response body too large");
  });

  it("caps an error body too", async () => {
    await expect(capResponseBody(new Response("123456", { status: 400 }), 5).text()).rejects.toThrow("response body too large");
  });

  it("stops reading an endless body and cancels its source", async () => {
    const cancel = vi.fn();
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024)),
      cancel,
    });
    await expect(capResponseBody(new Response(endless)).json()).rejects.toThrow("response body too large");
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
  });
});
