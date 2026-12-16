// Barrel (architecture rule 14). The composition root's one registration line
// (`registry.set('notion', new NotionConnector(instances))`) is the only
// external consumer.
export { NotionConnector, type NotionContainerConfig, type NotionInstanceConfig } from "./adapters/notion-connector.js";
export type { FetchImpl, Timing } from "./adapters/notion-api-client.js";
