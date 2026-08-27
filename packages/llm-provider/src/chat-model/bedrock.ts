// RawChatModel adapter — production default (spec-indexing.md "LLM provider
// abstraction"). AWS Bedrock Converse API. No business logic here
// (architecture rule 3).

import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";

import type { RawChatModel, RawCompletion } from "../domain/raw-chat-model.js";

export interface BedrockConfig {
  /** `BEDROCK_REGION` — also surfaced verbatim as `.host`. */
  region: string;
  /** `BEDROCK_MODEL_ID` — a Claude Sonnet-class model by convention (see
   * apps/server/src/config/llm-provider.config.ts's default). */
  modelId: string;
}

/** Minimal subset of `BedrockRuntimeClient` this adapter needs — kept
 * injectable so unit/contract tests can fake the transport (rule-testing
 * rule 4) without live AWS credentials. The real client satisfies this
 * shape structurally; no adapter-specific fake type is needed for
 * production use. */
export interface BedrockRuntimeClientLike {
  send(command: ConverseCommand): Promise<{
    output?: { message?: { content?: Array<{ text?: string }> } };
    usage?: { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number };
  }>;
}

export class BedrockChatModel implements RawChatModel {
  readonly provider = "bedrock" as const;
  readonly model: string;
  readonly host: string;
  private readonly client: BedrockRuntimeClientLike;

  constructor(config: BedrockConfig, client?: BedrockRuntimeClientLike) {
    this.model = config.modelId;
    this.host = config.region;
    // Standard AWS credential chain (instance/task IAM role in deployed
    // environments) — never long-lived keys passed here
    // (spec-indexing.md "Provider adapters"). Not passing `credentials`
    // lets the SDK's default provider chain resolve them.
    this.client = client ?? new BedrockRuntimeClient({ region: config.region });
  }

  async generateRaw(prompt: string, opts?: { maxTokens?: number }): Promise<RawCompletion> {
    const command = new ConverseCommand({
      modelId: this.model,
      messages: [{ role: "user", content: [{ text: prompt }] }],
      inferenceConfig: opts?.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : undefined,
    });

    const response = await this.client.send(command);
    const contentBlocks = response.output?.message?.content ?? [];
    const text = contentBlocks.map((block) => block.text ?? "").join("");

    return {
      text,
      usage: {
        inputTokens: response.usage?.inputTokens ?? 0,
        outputTokens: response.usage?.outputTokens ?? 0,
        cachedInputTokens: response.usage?.cacheReadInputTokens,
      },
    };
  }
}
