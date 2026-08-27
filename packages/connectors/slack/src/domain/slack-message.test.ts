import { describe, expect, it } from "vitest";

import { isBareReply, isThreadRoot, type SlackMessageApiPayload } from "./slack-message.js";

function payload(overrides: Partial<SlackMessageApiPayload> = {}): SlackMessageApiPayload {
  return {
    type: "message",
    ts: "1753315200.000100",
    user: "U1",
    text: "hello",
    ...overrides,
  };
}

describe("isThreadRoot", () => {
  it("is true when thread_ts equals the message's own ts", () => {
    const root = payload({ ts: "1753315200.000100", thread_ts: "1753315200.000100" });

    expect(isThreadRoot(root)).toBe(true);
  });

  it("is false for an unthreaded message (no thread_ts)", () => {
    const unthreaded = payload({ thread_ts: undefined });

    expect(isThreadRoot(unthreaded)).toBe(false);
  });

  it("is false for an unthreaded message with thread_ts explicitly null", () => {
    const unthreaded = payload({ thread_ts: null });

    expect(isThreadRoot(unthreaded)).toBe(false);
  });

  it("is false for a bare-reply-shaped message (thread_ts set but differs from its own ts)", () => {
    const bareReply = payload({ ts: "1753315201.000200", thread_ts: "1753315200.000100" });

    expect(isThreadRoot(bareReply)).toBe(false);
  });
});

describe("isBareReply", () => {
  it("is true when thread_ts is set and differs from the message's own ts", () => {
    const bareReply = payload({ ts: "1753315201.000200", thread_ts: "1753315200.000100" });

    expect(isBareReply(bareReply)).toBe(true);
  });

  it("is false for a thread root (thread_ts equals its own ts)", () => {
    const root = payload({ ts: "1753315200.000100", thread_ts: "1753315200.000100" });

    expect(isBareReply(root)).toBe(false);
  });

  it("is false for an unthreaded message (no thread_ts)", () => {
    const unthreaded = payload({ thread_ts: undefined });

    expect(isBareReply(unthreaded)).toBe(false);
  });

  it("is false for an unthreaded message with thread_ts explicitly null", () => {
    const unthreaded = payload({ thread_ts: null });

    expect(isBareReply(unthreaded)).toBe(false);
  });
});
