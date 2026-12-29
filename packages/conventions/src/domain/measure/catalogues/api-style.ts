// API styles (entry 37): which catalogued libraries mean which style. Data only; see `library-entry.ts`. The per-library items are not
// rendered for this category: the style is the claim. `@nestjs/common` also marks apps that are GraphQL- or gRPC-first (stated limit).
import type { LibraryEntry } from "./library-entry.js";

export const API_STYLES = ["rest", "graphql", "grpc", "mcp", "trpc", "openapi"] as const;
export type ApiStyle = (typeof API_STYLES)[number];

export const API_STYLE_LIBRARIES: Readonly<Record<ApiStyle, readonly LibraryEntry[]>> = {
  rest: [
    { name: "express", family: "js", specs: ["express"] },
    { name: "fastify", family: "js", specs: ["fastify"] },
    { name: "koa", family: "js", specs: ["koa"] },
    { name: "hono", family: "js", specs: ["hono"] },
    { name: "@nestjs/common", family: "js", specs: ["@nestjs/common"] },
  ],
  graphql: [
    { name: "graphql", family: "js", specs: ["graphql"] },
    { name: "@apollo/server", family: "js", specs: ["@apollo/server"] },
  ],
  grpc: [{ name: "@grpc/grpc-js", family: "js", specs: ["@grpc/grpc-js"] }],
  mcp: [{ name: "@modelcontextprotocol/sdk (server)", family: "js", specs: ["@modelcontextprotocol/sdk/server"] }],
  trpc: [{ name: "@trpc/*", family: "js", specs: ["@trpc/"] }],
  openapi: [],
};

/** Definition files by path (names only; the file is never read): `.proto`, `.graphql`/`.gql`, `openapi.*`/`swagger.*`. */
const API_DEFINITION_RECORD: Readonly<Record<ApiStyle, RegExp | null>> = {
  rest: null,
  graphql: /\.(graphql|gql)$/,
  grpc: /\.proto$/,
  mcp: null,
  trpc: null,
  openapi: /(^|\/)(openapi|swagger)[^/]*\.(json|ya?ml)$/i,
};
/** The same table as a Map, so callers look a style up with `.get()` instead of indexing by a variable. */
export const API_DEFINITION_FILES: ReadonlyMap<string, RegExp | null> = new Map(Object.entries(API_DEFINITION_RECORD));
