import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { describe, expect, it, vi } from "vitest";

import { BedrockChatModel, type BedrockRuntimeClientLike } from "./bedrock.js";

describe("BedrockChatModel", () => {
  it("surfaces the configured region as .host and model id as .model", () => {
    const client: BedrockRuntimeClientLike = { send: vi.fn() };
    const model = new BedrockChatModel({ region: "us-east-1", modelId: "anthropic.claude-x" }, client);
    expect(model.host).toBe("us-east-1");
    expect(model.model).toBe("anthropic.claude-x");
    expect(model.provider).toBe("bedrock");
  });

  it("sends a Converse command and parses the response", async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { content: [{ text: '{"foo":"bar"}' }] } },
      usage: { inputTokens: 12, outputTokens: 7 },
    });
    const model = new BedrockChatModel({ region: "us-east-1", modelId: "anthropic.claude-x" }, { send });

    const result = await model.generateRaw("say hello", { maxTokens: 100 });

    expect(send).toHaveBeenCalledWith(expect.any(ConverseCommand));
    const command = send.mock.calls[0]![0] as ConverseCommand;
    expect(command.input).toEqual({
      modelId: "anthropic.claude-x",
      messages: [{ role: "user", content: [{ text: "say hello" }] }],
      inferenceConfig: { maxTokens: 100 },
    });
    expect(result).toEqual({
      text: '{"foo":"bar"}',
      usage: { inputTokens: 12, outputTokens: 7, cachedInputTokens: undefined },
    });
  });

  it("joins multiple content blocks and defaults usage to zero when absent", async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { content: [{ text: "hello " }, { text: "world" }] } },
    });
    const model = new BedrockChatModel({ region: "us-east-1", modelId: "anthropic.claude-x" }, { send });

    const result = await model.generateRaw("hi");

    expect(result).toEqual({
      text: "hello world",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined },
    });
  });

  it("returns empty text without throwing when the response has no output at all", async () => {
    const send = vi.fn().mockResolvedValue({});
    const model = new BedrockChatModel({ region: "us-east-1", modelId: "anthropic.claude-x" }, { send });

    const result = await model.generateRaw("hi");

    expect(result).toEqual({
      text: "",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined },
    });
  });

  it("returns empty text without throwing when output has no message", async () => {
    const send = vi.fn().mockResolvedValue({ output: {} });
    const model = new BedrockChatModel({ region: "us-east-1", modelId: "anthropic.claude-x" }, { send });

    const result = await model.generateRaw("hi");

    expect(result).toEqual({
      text: "",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined },
    });
  });

  it("returns empty text without throwing when message has no content", async () => {
    const send = vi.fn().mockResolvedValue({ output: { message: {} } });
    const model = new BedrockChatModel({ region: "us-east-1", modelId: "anthropic.claude-x" }, { send });

    const result = await model.generateRaw("hi");

    expect(result).toEqual({
      text: "",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined },
    });
  });

  it("surfaces cacheReadInputTokens as cachedInputTokens when present", async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { content: [{ text: "hi" }] } },
      usage: { inputTokens: 5, outputTokens: 3, cacheReadInputTokens: 2 },
    });
    const model = new BedrockChatModel({ region: "us-east-1", modelId: "anthropic.claude-x" }, { send });

    const result = await model.generateRaw("hi");

    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 3, cachedInputTokens: 2 });
  });

  it("replaces a content block's missing text with an empty string, not a placeholder", async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { content: [{}, { text: "b" }] } },
    });
    const model = new BedrockChatModel({ region: "us-east-1", modelId: "anthropic.claude-x" }, { send });

    const result = await model.generateRaw("hi");

    expect(result.text).toBe("b");
  });

  it("constructs a real BedrockRuntimeClient scoped to the configured region when none is injected", () => {
    const model = new BedrockChatModel({ region: "eu-west-2", modelId: "anthropic.claude-x" });

    const client = (model as unknown as { client: BedrockRuntimeClient }).client;
    expect(client).toBeInstanceOf(BedrockRuntimeClient);
    expect(client.config.region).toBeDefined();
    return expect(client.config.region()).resolves.toBe("eu-west-2");
  });

  it("omits maxTokens from inferenceConfig when not provided", async () => {
    const send = vi.fn().mockResolvedValue({
      output: { message: { content: [{ text: "hi" }] } },
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    const model = new BedrockChatModel({ region: "us-east-1", modelId: "anthropic.claude-x" }, { send });

    await model.generateRaw("hi");

    const command = send.mock.calls[0]![0] as ConverseCommand;
    expect(command.input).toEqual({
      modelId: "anthropic.claude-x",
      messages: [{ role: "user", content: [{ text: "hi" }] }],
      inferenceConfig: undefined,
    });
  });
});
