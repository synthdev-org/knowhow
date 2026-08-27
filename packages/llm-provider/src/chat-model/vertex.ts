// RawChatModel adapter — first-class second prod adapter (spec-indexing.md
// "LLM provider abstraction"). GCP Vertex AI generative model. No business
// logic here (architecture rule 3).

import { VertexAI } from "@google-cloud/vertexai";

import type { RawChatModel, RawCompletion } from "../domain/raw-chat-model.js";

export interface VertexConfig {
  /** `VERTEX_PROJECT_ID`. */
  projectId: string;
  /** `VERTEX_LOCATION` — also surfaced verbatim as `.host`. */
  location: string;
  /** `VERTEX_MODEL_ID`. */
  modelId: string;
}

/** Minimal subset of the Vertex AI SDK's generative-model client this
 * adapter needs — kept injectable (rule-testing rule 4) so unit/contract
 * tests can fake the transport without Application Default Credentials.
 * The real SDK's `getGenerativeModel(...)` return value satisfies this
 * shape structurally. */
export interface VertexGenerativeModelLike {
  generateContent(request: {
    contents: Array<{ role: string; parts: Array<{ text: string }> }>;
    generationConfig?: { maxOutputTokens?: number };
  }): Promise<{
    response: {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        cachedContentTokenCount?: number;
      };
    };
  }>;
}

export class VertexChatModel implements RawChatModel {
  readonly provider = "vertex" as const;
  readonly model: string;
  readonly host: string;
  private readonly generativeModel: VertexGenerativeModelLike;

  constructor(config: VertexConfig, generativeModel?: VertexGenerativeModelLike) {
    this.model = config.modelId;
    this.host = config.location;
    // ADC / workload identity — the SDK's default auth resolution, never a
    // service-account key passed here (spec-indexing.md "Provider adapters").
    this.generativeModel =
      generativeModel ??
      new VertexAI({ project: config.projectId, location: config.location }).getGenerativeModel({
        model: config.modelId,
      });
  }

  async generateRaw(prompt: string, opts?: { maxTokens?: number }): Promise<RawCompletion> {
    const result = await this.generativeModel.generateContent({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: opts?.maxTokens !== undefined ? { maxOutputTokens: opts.maxTokens } : undefined,
    });

    const parts = result.response.candidates?.[0]?.content?.parts ?? [];
    const text = parts.map((part) => part.text ?? "").join("");

    return {
      text,
      usage: {
        inputTokens: result.response.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: result.response.usageMetadata?.candidatesTokenCount ?? 0,
        cachedInputTokens: result.response.usageMetadata?.cachedContentTokenCount,
      },
    };
  }
}
