// lexlegis law: enrichment guard pins (spec-shared-memory.md Phase 0 guard trace). Low-level companion to
// policy-never-reaches-llm.test.ts, which proves the behaviour against a hardcoded forbidden set; this pins the
// structural facts it relies on (text-level pins, comments stripped: a DB-backed stamping law is a Phase 1 entry item):
//  - LLM_FORBIDDEN_SOURCE_LIST equals exactly {agent-notes, agent-beliefs, conventions}, and both stay all-off / forced off;
//  - EVERY `UPDATE documents SET llm_enrichment = $n` statement (container stamp and tenant-default stamp) excludes
//    the forbidden list, and every call site binds LLM_FORBIDDEN_SOURCE_LIST;
//  - the accounts admin allowlist (INDEXING_POLICY_SOURCES, the only way to create a container policy row) omits them;
//  - every derived-row consumer keeps its real llm_enrichment predicate (not a comment mentioning it).
import { readFileSync } from "node:fs";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { INDEXING_POLICY_SOURCES } from "../packages/accounts/src/app/indexing-policy.ts";
import { applySourceLlmOverride, LLM_FORBIDDEN_SOURCE_LIST, sourcePolicyDefault } from "../packages/indexing/src/domain/container-indexing-policy.ts";

const PG = "../packages/indexing/src/adapters/postgres/";
const read = (f: string) => readFileSync(new URL(PG + f, import.meta.url), "utf8");
// Strips /* */, // and SQL -- comments so a comment that mentions a predicate cannot satisfy a pin.
const code = (f: string) => read(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*(\/\/|--).*$/gm, "").replace(/\s--.*$/gm, "");
const FORBIDDEN = ["agent-notes", "agent-beliefs", "conventions"] as const;

const STORE = code("pg-container-indexing-policy-store.ts");
// Consumers of the stamp: each regex is the real predicate that keeps forbidden-source documents out of a derived table.
const CONSUMERS: Array<[string, RegExp[]]> = [
  ["pg-raptor-store.ts", [/d\.llm_enrichment = true/, /d\.llm_enrichment = false/]],
  ["pg-community-store.ts", [/FROM documents WHERE tenant_id = \$1 AND \(llm_enrichment = false OR visibility IN \('private', 'group'\)\)/, /ed\.llm_enrichment = false/]],
  ["pg-reconciliation-source.ts", [/COALESCE\(pd\.llm_enrichment, false\)/, /d\.llm_enrichment = false/]],
  ["pg-index-query.ts", [/COALESCE\(d\.llm_enrichment, false\)/, /md\.llm_enrichment IS NOT TRUE/]],
];

// Static facts, computed once (not per generated run).
const staticViolations: string[] = [];
const stampStmts = [...STORE.matchAll(/`[^`]*UPDATE documents SET llm_enrichment = \$\d[^`]*`/g)].map((m) => m[0]);
if (stampStmts.length < 2) staticViolations.push(`expected >= 2 parameterised stamp statements, found ${stampStmts.length}`);
for (const stmt of stampStmts) {
  if (!/NOT \$\d OR NOT \((?:[a-z.]*source|\$\d) = ANY\(\$\d::text\[\]\)\)/.test(stmt)) staticViolations.push(`stamp statement lacks the forbidden-source exclusion: ${stmt.slice(0, 80).replace(/\s+/g, " ")}`);
}
const binds = STORE.match(/LLM_FORBIDDEN_SOURCE_LIST/g)?.length ?? 0;
if (binds < stampStmts.length + 1) staticViolations.push("a stamp call site no longer binds LLM_FORBIDDEN_SOURCE_LIST");
if ([...LLM_FORBIDDEN_SOURCE_LIST].sort().join() !== [...FORBIDDEN].sort().join()) staticViolations.push(`LLM_FORBIDDEN_SOURCE_LIST drifted from the policy law's hardcoded set: ${LLM_FORBIDDEN_SOURCE_LIST.join(",")}`);
for (const f of FORBIDDEN) if (INDEXING_POLICY_SOURCES.includes(f)) staticViolations.push(`${f} is in the accounts INDEXING_POLICY_SOURCES allowlist (container policy rows could target it)`);
for (const [file, preds] of CONSUMERS) {
  const src = code(file);
  for (const p of preds) if (!p.test(src)) staticViolations.push(`${file} lost its predicate ${p}`);
}

class EnrichmentGuardPinsLaw extends Law {
  private violations: string[] = [];

  given() {
    this.violations = [...staticViolations];
  }

  actions() {
    return [
      action("pin", { source: Gen.choice(FORBIDDEN) }, ({ source }) => {
        if (!LLM_FORBIDDEN_SOURCE_LIST.includes(source)) this.violations.push(`${source} left LLM_FORBIDDEN_SOURCE_LIST`);
        const off = { llmEnrichment: false, layer2Enabled: false, layer4Enabled: false };
        if (JSON.stringify(sourcePolicyDefault(source)) !== JSON.stringify(off)) this.violations.push(`${source} default policy is not all-off`);
        const on = { llmEnrichment: true, layer2Enabled: true, layer4Enabled: true, layer2Requested: true, layer4Requested: true, resolvedFrom: { llmEnrichment: "tenant", layer2Enabled: "tenant", layer4Enabled: "tenant" } };
        const f = applySourceLlmOverride(source, on as never);
        if (f.llmEnrichment || f.layer2Enabled || f.layer4Enabled || f.layer2Requested || f.layer4Requested) this.violations.push(`${source} override does not force off`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

lawTest(() => new EnrichmentGuardPinsLaw());
