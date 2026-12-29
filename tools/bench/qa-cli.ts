// `pnpm bench:qa`: LongMemEval end-to-end QA run. Each unique haystack session is ingested ONCE through the real DocumentIngest
// path, scoped `project:lme-<question_id>` for every question whose haystack holds it; each question is then searched with strict scope
// mode (its own haystack only), answered by an OpenAI-compatible chat model and judged by the same model (seppia locally).
// Resumable: --out holds state.json (tenant), ingested.txt and results.jsonl. Enrichment is live when GOLDEN_SET_LLM_PROVIDER
// is set (LLM_BASE_URL / LLM_MODEL), otherwise raw chunks. Needs a test Postgres (rule-testing rule 10) and the local embedder.
// Wiring is deliberately parallel to cli.ts (not shared) so the shipped `pnpm bench` path is untouched; see bench README.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { Pool } from "pg";

import { XenovaEmbedder, XenovaTokenCounter } from "@knowhow/embedding";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, EmbeddingTokenizer, PgContainerIndexingPolicyStore, PgDocumentStore, PgIndexQuery } from "@knowhow/indexing";
import { handleFetchTool, handleSearchTool } from "@knowhow/mcp-server";
import { BoundedConcurrencyReranker, MemoizingReranker, XenovaReranker } from "@knowhow/reranking";
import { GetRef, QueryPlanner, RankingPolicy, RuleBasedClassifier } from "@knowhow/search";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant } from "@knowhow/tenancy";

import assertSafeTestPostgres from "../assert-safe-test-postgres.js";
import { buildEnricher, buildEvalSearch, summarizeEnrichmentDegrades } from "../golden-set-search-eval.js";
import { buildRankingWeightsFromEnv } from "../ranking-weights-from-env.js";
import { sampleItems } from "./core.js";
import { answerPrompt, isAbstention, judgePrompt, parseVerdict, stripThinking, summarize, type QaQuestion, type QaRecord } from "./qa.js";

interface Turn { role: string; content: string }
interface Instance extends QaQuestionRaw {
  haystack_session_ids: string[];
  haystack_sessions: Turn[][];
  haystack_dates: string[];
}
interface QaQuestionRaw { question_id: string; question_type: string; question: string; answer: unknown; question_date: string }

interface Args { data: string; seed: number; limit: number; topK: number; out: string; concurrency: number; chatUrl: string; chatModel: string; maxContextChars: number }

function parseArgs(argv: readonly string[]): Args {
  const a: Args = { data: "", seed: 1, limit: 500, topK: 10, out: "", concurrency: 4, chatUrl: "http://127.0.0.1:8003/v1", chatModel: "seppia", maxContextChars: 60_000 };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!;
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${flag} requires a value`);
    const n = Number(v);
    switch (flag) {
      case "--data": a.data = v; break;
      case "--out": a.out = v; break;
      case "--chat-url": a.chatUrl = v; break;
      case "--chat-model": a.chatModel = v; break;
      case "--seed": a.seed = n; break;
      case "--limit-questions": a.limit = n; break;
      case "--top-k": a.topK = n; break;
      case "--concurrency": a.concurrency = n; break;
      case "--max-context-chars": a.maxContextChars = n; break;
      default: throw new Error(`unrecognized argument "${flag}"`);
    }
  }
  if (!a.data || !a.out) throw new Error("--data <longmemeval_s json> and --out <dir> are required");
  for (const [k, v] of Object.entries({ seed: a.seed, limit: a.limit, topK: a.topK, concurrency: a.concurrency, maxContextChars: a.maxContextChars })) {
    if (!Number.isInteger(v) || v < 1) throw new Error(`--${k} must be an integer >= 1`);
  }
  if (a.topK > 50) throw new Error("--top-k is capped at 50 (knowhow_search's wire limit)");
  return a;
}

async function chat(a: Args, prompt: string, maxTokens: number): Promise<string> {
  const res = await fetch(`${a.chatUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: a.chatModel, messages: [{ role: "user", content: prompt }], temperature: 0, max_tokens: maxTokens, chat_template_kwargs: { enable_thinking: false } }),
    signal: AbortSignal.timeout(600_000),
  });
  if (!res.ok) throw new Error(`chat model returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const text = body.choices?.[0]?.message?.content;
  if (typeof text !== "string") throw new Error("chat model returned no content");
  return stripThinking(text);
}

async function pool<T>(items: readonly T[], concurrency: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const all = JSON.parse(readFileSync(args.data, "utf-8")) as Instance[];
  if (!Array.isArray(all)) throw new Error("expected a JSON array of LongMemEval instances");
  const chosen = sampleItems(all, Math.min(args.limit, all.length), args.seed);

  // session id -> {content, scopes}; a session shared by several questions carries every question's scope.
  const sessions = new Map<string, { content: string; scopes: string[] }>();
  for (const x of chosen) {
    x.haystack_session_ids.forEach((id, j) => {
      const s = sessions.get(id) ?? { content: `Session date: ${x.haystack_dates[j] ?? "unknown"}\n${x.haystack_sessions[j]!.map((t) => `${t.role}: ${t.content}`).join("\n")}`, scopes: [] };
      s.scopes.push(`project:lme-${x.question_id}`);
      sessions.set(id, s);
    });
  }

  const { POSTGRES_DB, POSTGRES_USER, POSTGRES_HOST = "localhost", POSTGRES_PORT = "5432", POSTGRES_PASSWORD } = process.env;
  if (!POSTGRES_DB || !POSTGRES_USER) throw new Error("missing POSTGRES_DB / POSTGRES_USER (run through doppler, with the compose postgres migrated)");
  assertSafeTestPostgres();
  mkdirSync(args.out, { recursive: true });
  const statePath = path.join(args.out, "state.json");
  const ingestedPath = path.join(args.out, "ingested.txt");
  const resultsPath = path.join(args.out, "results.jsonl");

  const pg = new Pool({ host: POSTGRES_HOST, port: Number(POSTGRES_PORT), database: POSTGRES_DB, user: POSTGRES_USER, password: POSTGRES_PASSWORD, connectionTimeoutMillis: 5_000 });
  const pools = { default: pg };
  try {
    const tenantResolver = new PgTenantResolver(pg);
    let state: { tenantKey: string; tenantId: string };
    if (existsSync(statePath)) {
      state = JSON.parse(readFileSync(statePath, "utf-8"));
    } else {
      const tenantKey = `lme-${args.seed}-${randomUUID().slice(0, 8)}`;
      const { tenant } = await new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pg) }).execute({ key: tenantKey, name: `LongMemEval QA ${tenantKey}` });
      state = { tenantKey, tenantId: tenant.id };
      writeFileSync(statePath, JSON.stringify(state));
    }
    const embedder = new XenovaEmbedder();
    const tokenCounter = await XenovaTokenCounter.create();
    const graphStore = new AgeGraphStore(pools, tenantResolver);
    const { enricher, liveLlm } = buildEnricher();
    const ingest = new DocumentIngestService({
      chunker: new DefaultChunker(new EmbeddingTokenizer(tokenCounter)),
      enricher,
      embedder,
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore,
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools as never, tenantResolver),
    });
    const indexQuery = new PgIndexQuery(pools, tenantResolver, graphStore);
    const getRef = new GetRef({ indexQuery });
    const search = buildEvalSearch(
      {
        embedder,
        queryRewriter: enricher,
        indexQuery,
        queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
        rankingPolicy: new RankingPolicy(buildRankingWeightsFromEnv()),
        reranker: new MemoizingReranker(new BoundedConcurrencyReranker(new XenovaReranker(), undefined)),
        rerankEnabled: true,
        scopeFeaturesEnabled: true,
      },
      false,
    );
    const now = new Date().toISOString();

    await summarizeEnrichmentDegrades(liveLlm, async () => {
      const done = new Set(existsSync(ingestedPath) ? readFileSync(ingestedPath, "utf-8").split("\n").filter(Boolean) : []);
      const todo = [...sessions].filter(([id]) => !done.has(id));
      console.info(`ingest: ${sessions.size} unique sessions, ${done.size} already done, ${todo.length} to go`);
      let n = 0;
      await pool(todo, args.concurrency, async ([id, s]) => {
        assertSafeTestPostgres();
        await ingest.indexDocument({
          tenantId: state.tenantId, source: "longmemeval", sourceID: id, sourceUrl: null, title: id, content: s.content, format: "plaintext",
          assertedAt: now, metadata: {}, contextDefaults: { scopes: s.scopes, trustTier: 2, sensitivity: "internal" },
        });
        appendFileSync(ingestedPath, `${id}\n`);
        if (++n % 50 === 0) console.info(`ingest: ${n}/${todo.length}`);
      });

      const answered = new Set(existsSync(resultsPath) ? readFileSync(resultsPath, "utf-8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id) : []);
      const questions = chosen.filter((x) => !answered.has(x.question_id));
      console.info(`qa: ${chosen.length} questions, ${answered.size} already done`);
      for (const x of questions) {
        const t0 = performance.now();
        const q: QaQuestion = { id: x.question_id, type: x.question_type, question: x.question, answer: String(x.answer), questionDate: x.question_date };
        const out = await handleSearchTool(
          { query: x.question, limit: args.topK, query_context: { scopes: [`project:lme-${x.question_id}`], scope_mode: "strict" } } as never,
          { tenantId: state.tenantId, accessLevel: "internal" },
          { search, compactFactContextEnabled: false },
        );
        const contexts: string[] = [];
        let chars = 0;
        for (const r of out.results) {
          // Search returns a short preview; an agent would knowhow_fetch the hit, so the benchmark does the same.
          const full = r.content_truncated ? (await handleFetchTool({ ref: r.ref }, { tenantId: state.tenantId, accessLevel: "internal" }, { getRef })).content : r.content;
          if (chars + full.length > args.maxContextChars) break;
          contexts.push(full);
          chars += full.length;
        }
        const hypothesis = await chat(args, answerPrompt(contexts, q), 512);
        const verdict = await chat(args, judgePrompt(q, hypothesis), 16);
        const rec = { id: q.id, type: q.type, abstention: isAbstention(q.id), correct: parseVerdict(verdict), hypothesis, gold: q.answer, hits: out.results.length, hitTypes: out.results.map((r) => r.ref.split(":", 1)[0]), contextChars: chars, seconds: Math.round((performance.now() - t0) / 100) / 10 };
        appendFileSync(resultsPath, `${JSON.stringify(rec)}\n`);
        console.info(`${rec.id} ${rec.type} ${rec.correct ? "correct" : "wrong"} (${rec.seconds}s, ${rec.hits} hits)`);
      }
    });

    const records = readFileSync(resultsPath, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as QaRecord);
    const report = {
      benchmark: "longmemeval_s_cleaned (QA, per-question haystack via strict scopes)",
      seed: args.seed,
      questionsSampled: chosen.length,
      ...summarize(records),
      environment: {
        answerAndJudgeModel: `${args.chatModel} @ ${args.chatUrl} (the SAME local model answers and judges; not the reference GPT-4o judge)`,
        enrichment: liveLlm ? `live LLM (${process.env.LLM_MODEL ?? "default"})` : "none (raw chunks)",
        topK: args.topK, rerank: true, embedderModel: embedder.model, gitSha: gitSha(), node: process.version,
        judgePrompts: "reconstructed from memory, not diffed against evaluate_qa.py",
      },
    };
    writeFileSync(path.join(args.out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.info(JSON.stringify(report, null, 2));
    console.warn(`bench:qa: tenant "${state.tenantKey}" and its documents remain in ${POSTGRES_DB}; no purge port exists, reset that database afterwards.`);
    return 0;
  } finally {
    await pg.end();
  }
}

function gitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (error) => { console.error(`bench:qa: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; },
);
