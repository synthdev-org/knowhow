// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). The composition root's one registration line
// (`registry.set('slack', new SlackConnector(instances))`, wired in a later
// stage) is this module's only external consumer.
export { SlackConnector, type SlackChannelConfig, type SlackInstanceConfig } from "./adapters/slack-connector.js";
export type { SlackDigestGranularity } from "./domain/digest-bucket.js";

