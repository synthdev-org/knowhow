import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

// docker-compose.yml passes env through an explicit allowlist: an unlisted
// variable is silently ignored regardless of Doppler (plan-workstream-4.md 3a).
describe("docker-compose.yml env allowlist", () => {
  const compose = readFileSync(resolve(__dirname, "../../../docker-compose.yml"), "utf8");
  it.each(["SEARCH_INCLUDE_SUMMARIES", "SEARCH_RERANK_ENABLED", "SEARCH_ADAPTIVE_ROUTING", "SEARCH_MULTI_QUERY", "SEARCH_MULTI_QUERY_CONTINUATION_MAX", "INDEXING_HYBRID_RETRIEVAL", "INDEXING_RECURRING_WINDOWS", "INDEXING_HNSW_EF_SEARCH", "INDEXING_HNSW_ITERATIVE_SCAN", "INDEXING_SKIP_UNCHANGED", "INDEXING_DEDUP_SALT", "CONVENTIONS_ENABLED", "CONVENTIONS_LLM_ENABLED", "CONVENTIONS_TENANT_IDS", "CONVENTIONS_TOKEN_BUDGET", "CONVENTIONS_DISABLED_ITEMS", "CONVENTIONS_PATTERNS_ENABLED", "CONVENTIONS_RULES_ENABLED", "CONVENTIONS_RULES_MAX", "CONVENTIONS_RULES_DISABLED_CLASSES"])(
    "lists %s",
    (name) => {
      expect(compose).toMatch(new RegExp(`^\\s*-\\s*${name}\\s*$`, "m"));
    },
  );
});
