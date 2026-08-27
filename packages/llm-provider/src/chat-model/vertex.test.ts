import { describe, expect, it, vi } from "vitest";

import { VertexChatModel, type VertexGenerativeModelLike } from "./vertex.js";

describe("VertexChatModel", () => {
  it("surfaces the configured location as .host and model id as .model", () => {
    const generativeModel: VertexGenerativeModelLike = { generateContent: vi.fn() };
    const model = new VertexChatModel(
      { projectId: "proj", location: "us-central1", modelId: "gemini-x" },
      generativeModel,
    );
    expect(model.host).toBe("us-central1");
    expect(model.model).toBe("gemini-x");
    expect(model.provider).toBe("vertex");
  });

  it("sends a generateContent request and parses the response", async () => {
    const generateContent = vi.fn().mockResolvedValue({
      response: {
        candidates: [{ content: { parts: [{ text: '{"foo":"bar"}' }] } }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7 },
      },
    });
    const model = new VertexChatModel(
      { projectId: "proj", location: "us-central1", modelId: "gemini-x" },
      { generateContent },
    );

    const result = await model.generateRaw("say hello", { maxTokens: 100 });

    expect(generateContent).toHaveBeenCalledWith({
      contents: [{ role: "user", parts: [{ text: "say hello" }] }],
      generationConfig: { maxOutputTokens: 100 },
    });
    expect(result).toEqual({
      text: '{"foo":"bar"}',
      usage: { inputTokens: 12, outputTokens: 7, cachedInputTokens: undefined },
    });
  });

  it("joins multiple parts and defaults usage to zero when absent", async () => {
    const generateContent = vi.fn().mockResolvedValue({
      response: { candidates: [{ content: { parts: [{ text: "hello " }, { text: "world" }] } }] },
    });
    const model = new VertexChatModel(
      { projectId: "proj", location: "us-central1", modelId: "gemini-x" },
      { generateContent },
    );

    const result = await model.generateRaw("hi");

    expect(result).toEqual({
      text: "hello world",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined },
    });
  });

  it("returns empty text when there are no candidates", async () => {
    const generateContent = vi.fn().mockResolvedValue({ response: {} });
    const model = new VertexChatModel(
      { projectId: "proj", location: "us-central1", modelId: "gemini-x" },
      { generateContent },
    );

    const result = await model.generateRaw("hi");

    expect(result.text).toBe("");
  });

  it("returns empty text without throwing when the candidates array is empty", async () => {
    const generateContent = vi.fn().mockResolvedValue({ response: { candidates: [] } });
    const model = new VertexChatModel(
      { projectId: "proj", location: "us-central1", modelId: "gemini-x" },
      { generateContent },
    );

    await expect(model.generateRaw("hi")).resolves.toEqual({
      text: "",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined },
    });
  });

  it("returns empty text without throwing when the candidate has no content", async () => {
    const generateContent = vi.fn().mockResolvedValue({ response: { candidates: [{}] } });
    const model = new VertexChatModel(
      { projectId: "proj", location: "us-central1", modelId: "gemini-x" },
      { generateContent },
    );

    await expect(model.generateRaw("hi")).resolves.toEqual({
      text: "",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: undefined },
    });
  });

  it("falls back to an empty string for a part missing text, without dropping the parts that have it", async () => {
    const generateContent = vi.fn().mockResolvedValue({
      response: { candidates: [{ content: { parts: [{ text: "hello " }, {}, { text: "world" }] } }] },
    });
    const model = new VertexChatModel(
      { projectId: "proj", location: "us-central1", modelId: "gemini-x" },
      { generateContent },
    );

    const result = await model.generateRaw("hi");

    expect(result.text).toBe("hello world");
  });
});
