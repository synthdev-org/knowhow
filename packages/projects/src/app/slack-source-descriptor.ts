// The `slack` source type (Phase 8B): one channel, read with a pasted bot token. The token goes to the fixed host slack.com
// only, and the channel id is the container key and cannot change, so a blank token on update always keeps the stored one
// (R3: there is no editable target to redirect it to). Error text never echoes the token (R2).

import { ValidationError } from "../domain/errors.js";
import type { SourceProbe, SourceTypeDescriptor, SourceValidationContext, ValidatedSourceConfig } from "../domain/ports.js";

export interface SlackSourceDescriptorDeps {
  readonly probe: SourceProbe;
}

/** Public channels (`C`) and private channels the bot was invited to (`G`). Never DMs (`D`) or group DMs: a bot token must not be pointed at them. */
const CHANNEL_ID = /^[CG][A-Z0-9]{8,30}$/;
const BOT_TOKEN = /^xoxb-[A-Za-z0-9-]{10,290}$/;
const GRANULARITIES: ReadonlySet<unknown> = new Set(["hour", "day", "week"]);
const KEYS: ReadonlySet<string> = new Set(["channelId", "digestGranularity", "token"]);

export const isSlackChannelId = (value: unknown): value is string => typeof value === "string" && CHANNEL_ID.test(value);

function validateChannel(config: Readonly<Record<string, unknown>>, context: SourceValidationContext): string {
  for (const key of Object.keys(config)) {
    if (!KEYS.has(key)) throw new ValidationError(key, "is not a supported setting");
  }
  const channelId = config.channelId ?? context.currentKey;
  if (!isSlackChannelId(channelId)) throw new ValidationError("channelId", "must be a Slack channel id such as C0123456789");
  if (context.currentKey !== undefined && channelId !== context.currentKey) throw new ValidationError("channelId", "cannot be changed: add a new source instead");
  if (context.currentKey === undefined && context.takenKeys.has(channelId)) {
    throw new ValidationError("channelId", "is already used by another source", "duplicate");
  }
  return channelId;
}

export class SlackSourceDescriptor implements SourceTypeDescriptor {
  readonly source = "slack";

  constructor(private readonly deps: SlackSourceDescriptorDeps) {}

  async validate(config: Readonly<Record<string, unknown>>, context: SourceValidationContext): Promise<ValidatedSourceConfig> {
    const channelId = validateChannel(config, context);
    if (config.digestGranularity !== undefined && !GRANULARITIES.has(config.digestGranularity)) {
      throw new ValidationError("digestGranularity", "must be hour, day or week");
    }

    const out = { containerKey: channelId, config: { channelId, ...(config.digestGranularity !== undefined ? { digestGranularity: config.digestGranularity } : {}) } };
    const token = config.token;
    if (token === undefined || token === "") {
      if (context.currentKey === undefined) throw new ValidationError("token", "is required", "credential_required");
      return out;
    }
    if (typeof token !== "string" || !BOT_TOKEN.test(token)) {
      throw new ValidationError("token", "must be a Slack bot token (it starts with xoxb-)", "invalid_credential");
    }
    const outcome = await this.deps.probe.probe({ tenantId: context.tenantId, source: "slack", target: { channelId }, token });
    if (outcome === "refused") throw new ValidationError("token", "was refused, or the bot cannot read this channel: invite it to the channel", "credential_refused");
    if (outcome === "unreachable") throw new ValidationError("token", "could not be checked right now: try again", "target_unreachable");
    return { ...out, secret: { kind: "slack_bot_token", value: token } };
  }
}
