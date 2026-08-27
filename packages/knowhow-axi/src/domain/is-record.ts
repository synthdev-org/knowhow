// Shared structural-type guard for narrowing untyped wire JSON at a module
// boundary — every `app/*-command.ts` file, `adapters/mcp-client.ts`, and
// `tool-error.ts` independently reimplemented this identical check before
// being pulled out here (code-review finding).
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
