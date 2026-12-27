# Agent memory: state of the art for five feature areas

Date: 2026-12-27. Status: research input to `docs/plans/plan-agent-memory.md`. Not a decision record.

Evidence labels used throughout: **[read]** the researcher fetched the page (via a WebFetch summary, so wording is paraphrase); **[snippet]** seen only in a search result or a third-party mirror; **[inferred]** the researcher's own reasoning. Most sources carry no publication date; everything was last seen 2026-12-27. The notes were written by a weaker model, so treat single-source claims with care.

## Summary

Leading memory systems (Hindsight, mem0, Zep/Graphiti, Letta, Cognee, supermemory) share one shape. Every record carries a scope key (bank, user, group, dataset, container tag), and most vendors say that key is not by itself authorization; the app must enforce it. Permission is mostly per container, rarely per memory, and private-to-shared promotion is not a first-class feature in any system read. Write access over MCP is usually one verb per intent (add, retain, remember) with a mandatory scope key and coarse auth; bulk-delete tools and "proxy" tools are the weak points. Lifecycle favours soft invalidation (keep history, mark superseded) over hard delete; documented delete cascades to derived data are rare. LLM cost is mostly metered, not budgeted: vendors expose concurrency caps, batch sizes and local-model options, while spend limits come from gateways (LiteLLM, Helicone). Consolidation into "observations" or beliefs is moving toward async, evidence-linked, non-destructive designs; mem0 went the other way and dropped update/delete at write time. Security preprints (mostly abstract-level) treat write channels and shared stores as the main poisoning and leakage surface. Almost no cost, over-saving or leakage figure is independently measured.

---

## 1. Private vs shared visibility

### What leading systems do

| System | Isolation unit | Sharing model | Enforcement note |
|---|---|---|---|
| Hindsight | `bank_id` (one "brain" per user, agent or project); README says strict, no cross-bank leakage [read] | Not described. README advises tags and filters for per-user inside one bank [read] | Access control, visibility levels, promotion not on the README [read] |
| mem0 | `user_id`, `agent_id`, `app_id`, `run_id` tags [read] | No org-level or cross-user model on the entity-scope page [read] | A `user_id` filter alone matches any `agent_id`/`run_id`; missing filters widen scope [read + inferred] |
| Graphiti / Zep | `group_id` namespaces; multi-value `group_ids` for cross-namespace reads [read; multi-value snippet] | Zep user-group policies pick shared graphs; OIDC and ABAC are Enterprise-only [snippet] | Docs say a namespace filter does not replace application authorization [read] |
| Letta | Shared memory block attached to several agents via `block_ids` [read] | Attachment is the only mechanism; read-only is per block, not per agent [read] | No access control beyond attachment [read] |
| Cognee | Dataset; principals are users, tenants, roles [read] | Permissions read/write/delete/share; share = grant onward [read] | Enforced per user + dataset in graph and vector stores when `ENABLE_BACKEND_ACCESS_CONTROL` is on [read]; on by default from 0.5.0 where supported [snippet] |
| supermemory | `containerTag`, a "hard isolation boundary", required on every call [read] | Keys and org members can be limited to tags; out-of-scope gets 403 [read] | No cross-tag sharing or promotion found (not confirmed absent) [inferred] |
| Engram (team MCP) | `scope: project` vs `personal` | Team sync | Its guide says scope labels do not filter sync, so they are not enforcement [snippet] |
| Collaborative Memory (arXiv 2505.18279) | Private fragments vs shared fragments under policy [read, abstract] | Read/write policies over user-agent-resource graphs; immutable provenance per fragment [read, abstract] | "Provable" adherence claim is from the abstract only |

Research note: record-level private/shared is rare outside this paper.

### Recurring patterns

1. A tag, id or namespace on every record is the isolation key.
2. Most vendors state the tag is not authorization (Graphiti, Engram); supermemory calls its tag an authorization boundary. The app must enforce it either way.
3. Per-user private memory is a per-user key; team sharing is a shared key or a grant to a group or tenant.
4. Granularity is the container, not the memory.
5. Shared writable memory has lost-update risk: Letta `memory_rethink` is last-writer-wins, `memory_insert` is append-safe [read]. Recommended: one owner rewrites, others append.
6. Silent defaults leak: a missing `user_id` or filter widens scope. Some community mem0 MCP wrappers fall back to a default user bucket [snippet, unverified].
7. Private-to-shared promotion is a re-tag, a re-write or a grant (Cognee), not a feature.
8. Scope labels are advisory unless enforced in storage or the query layer.

### Risks

- Cross-user leakage through ordinary similarity retrieval in pooled stores (MemLeak, NeurIPS 2026 listing) and poisoning of a shared bank via normal queries (arXiv 2604.01350) [snippet, abstracts only; figures not read].
- Dormant payloads in long-term memory (arXiv 2605.01970), delayed poisoning (2605.15338) [snippet].
- Vendor advice (MindStudio blog): enforce scope with row-level security in the database, not in the prompt [snippet, vendor opinion].
- The MCP authorization spec lets a client act for a user but leaves record-level visibility to each server [snippet of a secondary summary; primary spec not checked].
- Hindsight's own visibility and sharing behaviour is unknown from public pages read.

---

## 2. MCP write tools

### What leading systems do

| System | Write tools | Scope key | Auth | Notable |
|---|---|---|---|---|
| Hindsight | `retain` (async), `sync_retain`, `create_*`, `update_*`, `refresh_mental_model` [read] | `bank_id` via URL path, `X-Bank-Id` header or env default | Open by default; optional API key; read/write split only by tool hints and `mcp_enabled_tools` [read] | `update_bank` changes instructions for every connected agent; `create_bank` returns the existing bank; no dedup for repeated `retain` stated [read] |
| mem0 (archived repo, hosted server) | `add_memory`, `update_memory`, `delete_memory`, `delete_all_memories`, `delete_entities` [read] | `user_id`, default `mem0-mcp` | `MEM0_API_KEY` | Returns raw API JSON; v2 API reportedly replaced `user_id` with a `filters` object [snippet] |
| Graphiti MCP | `add_memory`, `add_triplet` (skips extraction), `delete_episode`, `clear_graph` [read] | `group_id` required, no default | None; page says anyone reaching the server can read or delete all data [read] | `clear_graph` is a one-call wipe [read, inferred no confirmation] |
| Official MCP `memory` server | `create_entities` (skips existing), `create_relations`, `add_observations`, deletes [read] | None | None stated; binds localhost | JSONL file rewritten on every write [read] |
| Cognee MCP | `remember` (file ≤10 MB, `background` flag), `improve`, `forget` (`everything=true` wipes), `remember_turn`, `add_feedback` [read] | dataset | UUID does not grant access; write to a read-only shared dataset fails rather than falling back to personal [read] | `call_tool` proxy runs any tool, so it is a hidden write path [read] |
| supermemory | `add_memory`, `forget_memory` [read] | `namespace` on `add_memory` | OAuth only on the remote server [read] | Docs say save when content is final; a guided-save UI lets the user review [read] |
| Claude memory tool (not MCP) | `view`, `create`, `str_replace`, `insert`, `delete`, `rename` [read] | App-defined per-user mapping | App enforces; path traversal warned explicitly | API injects a "view memory first" prompt; add your own secret stripping; expiry is app-side [read] |

### Recurring patterns

- One verb per write intent, separate read verbs, separate delete verbs.
- A mandatory scope key on every call, matched on read and write.
- Auth is coarse: open on localhost or one API key. Cognee's dataset ACL is the closest to per-user write control.
- Escape hatches bypass the intended path: Cognee `call_tool`, Graphiti `add_triplet`, Hindsight `update_bank`.
- Bulk destructive tools exist everywhere and should be gated.
- Async writes (Hindsight `retain`, Cognee `background`) need a status tool; a read just after a write can miss.
- Idempotency is by name or explicit id; dedup of repeated free text is not documented anywhere checked.
- Tool descriptions are the only over-saving control seen (supermemory, Claude).
- No server-side secret scanning was found in any source read.

### MCP spec features that apply

From the MCP tools page (2026-07-28 revision) [read]: tool `annotations` exist and clients must treat them as untrusted unless the server is trusted. `outputSchema` with `structuredContent` is supported. Protocol errors are separate from tool execution errors (`isError: true`), which are meant for model self-correction. Servers must validate input, check access and rate-limit; clients should confirm sensitive operations. The 2026-07-28 revision adds `input_required` and `elicitation/create` for mid-call confirmation. Handles returned by stateful tools are bearer tokens if unauthenticated. The annotation field names and defaults (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) were not verified this session; the researcher recalled them from memory only. OAuth 2.1 for remote servers was not fetched.

### Risks

- Write channels are the poisoning surface: arXiv 2606.04329 reports four write channels, nine structural weaknesses and about 50% attack success across two agent systems [snippet, abstract only]; 2607.14611 and 2605.01970 [snippet].
- Over-saving and clutter: only anecdotal; no measured rates found.
- Version drift between tool schemas (mem0 `user_id` to `filters`; Cognee 1.0 removed `cognify`/`search`/`prune`).

---

## 3. Lifecycle and forgetting

### What leading systems do

| System | Delete | Expiry / decay | Cascade to derived data |
|---|---|---|---|
| mem0 | `delete(id)`, `batch_delete` (max 1000), `delete_all(filters)`; `"*"` wipes an entity type [read] | None found [inferred]; v3 community notes say counts grow, use expiry/delete API [snippet] | Page silent on graph, embeddings, history [read] |
| Graphiti / Zep | Episode delete exists; facts invalidated, not deleted; `valid_at`/`invalid_at`/`expired_at` (two clocks) [read + snippet] | Invalidation is LLM-judged contradiction resolution [snippet] | Unclear whether episode delete removes derived facts [read] |
| Hindsight | README mentions no delete, TTL or decay [read]; MCP lists `delete_*`, `clear_*` [read, from R2] | None found | Unknown |
| Letta | Archival delete by the agent (legacy) [snippet] | Context overflow summarised recursively; full history kept in recall storage [snippet] | Not found |
| Cognee | `forget()` at item, dataset, everything levels; item delete removes graph nodes and vectors, keeping shared nodes [read] | None found | Explicit for items and datasets [read]; deleted bytes persist on disk until compaction (LanceDB) [read] |

Papers on decay (all abstract or snippet): FadeMem 2601.18642 (exponential, claims 45% storage cut), Oblivion 2604.00131 (decay lowers accessibility, no deletion), FSFM 2604.20300 (taxonomy: passive decay, active deletion, safety-triggered, reinforcement), 2605.08538 (half-life about 29 days), SSGM survey 2603.11768 (Weibull decay). Whether decayed items are removed or merely demoted is unstated in several.

### Recurring patterns

- Soft invalidation beats hard delete (Graphiti, Oblivion, FadeMem, Hindsight refinement).
- Decay curves are exponential or Weibull, reinforced on access (papers only).
- Delete by source id is the common API; cascade to derived data is rarely documented.
- Two clocks (event time vs ingest time) separate "superseded" from "erased".
- Per-user or per-dataset bulk delete is the GDPR primitive; wildcard deletes are dangerous.
- Verification is by retrieval test, not storage inspection (mem0 guide, Cognee caveat).
- Staleness of code-anchored memories: no surveyed system documents it; not searched in depth.

### Risks

- Derived artifacts (graph edges, summaries, beliefs) can keep answering about a deleted subject. One hackathon write-up reports this for a legacy Cognee delete [snippet, single author].
- Whether any of this satisfies GDPR Art. 17, including backups and derived data, is a legal question no source settles. The mem0 GDPR guide is vendor marketing [read].

---

## 4. LLM cost control and admin configurability

### What leading systems do

| System | Cost drivers | Operator controls | Spend limits |
|---|---|---|---|
| Hindsight | One LLM call per ~3,000-char chunk; one embedding per fact [read]; consolidation about 12.5 LLM calls/round ceiling at defaults [read] | Env/server first, then per-tenant, then per-bank (config hierarchy) [read]; per-stage concurrency caps; chunk size and batch size; consolidation batch (8) and per-round cap (100); prompt-cache toggle; small "decision" models; content-hash delta retain skips unchanged chunks [read] | None found: no budgets, caps, rate limits or dollar figures [read]. Prometheus metrics and webhooks for metering [read] |
| mem0 v3 | Single ADD-only LLM call per write [read] | Not described | None. Claims "about 2x faster extraction" (baseline unnamed) and "3-4x lower token cost than full-context" with no method [read] |
| Graphiti | Several LLM calls per episode (mirror estimate, unverified) [snippet]; peak calls = ingestion window x `max_coroutines` [read] | `max_coroutines`, `concurrent_ingestion`, `add_episode_bulk` | No response cache or token tracking described [read]. Docs conflict on `max_coroutines` (default 20 vs "set low") [read] |
| Letta | Sleep-time agent is a second agent; triggers after N steps or compaction [read] | `/sleeptime`, "Dream settings" in the web app [read]; default N not given | Not found. Paper claims about 5x less test-time compute and 2.5x lower cost per query by amortisation [snippet; paper not read] |
| Cognee | Not quantified | Keyless local mode (GLiNER, local embeddings) [read]; provider choice | None found [read] |
| supermemory | Not quantified | Local embeddings; bring-your-own OpenAI-compatible model [read] | None found [read] |

Gateways supply what memory products mostly do not:
- **LiteLLM**: USD budgets at proxy, key, user and team scope with reset periods; per-model budgets and rate-limit tiers are Enterprise [snippet; docs not read directly].
- **Helicone**: rate limits per user or custom property, cost-based limit in cents, 60 s minimum window, 429 on exceed; token-based limits "coming soon" [read].
- **Langfuse**: cost attribution by user, tags, metadata; alerts on spend threshold; no enforcement described [read].

### Recurring patterns

- Write-path LLM calls scale with ingested chunks or episodes, not bank size.
- Separate caps per stage (retain, reflect, consolidation).
- Skip unchanged content by hash.
- Background work bounded per round.
- Cheap local models for embeddings and extraction tiers.
- Knobs live at env/server level first; per-tenant is second and rare.
- Memory products meter; gateways enforce budgets.
- Vendors publish retrieval-token and accuracy figures, rarely dollars per write.

### Cost figures

Unsourced to primary text: three 2026 arXiv cost numbers (2603.04814: $0.0435 per conversation write on GPT-5-nano; 2609.25054: 146-157k tokens per history; 2609.34227: $0.211 per 1,000 turns) were seen in snippets only, at mid-2026 prices, not peer-reviewed. No shared write-cost benchmark exists in what was found.

---

## 5. Observations and consolidation

### What leading systems do

| System | Approach |
|---|---|
| Hindsight | Background consolidation groups facts into deduplicated beliefs; each observation keeps evidence quotes and a proof count; beliefs are "refined rather than overwritten" (strengthen, weaken, extend); mental models are standing answers read from the database with no LLM call [read]. Contradiction process, deletion cascade and numeric confidence are not stated on the page [read]. |
| mem0 v3 | ADD-only single pass; changed facts are stored beside old ones and retrieval ranks current above outdated [read]. The v2 two-call ADD/UPDATE/DELETE step was removed; the reason is not stated [read]. A GitHub issue reports `add()` no longer emits UPDATE/DELETE [snippet]. |
| Graphiti | Contradicted edges get `invalid_at`, not deleted; an LLM call compares each new edge with similar existing ones [snippet]. |
| Letta | Sleep-time agent edits shared memory blocks asynchronously; marked experimental [snippet]. |
| Cognee | `memify()` deprecated in favour of `improve()`; LLM rewrite of entity descriptions also deprecated; cross-connect links, never merges [snippet]. |
| A-MEM (2502.12110) | Linked notes; a new memory can update attributes of older notes [snippet]. |
| RAPTOR (2401.18059) | Offline recursive cluster-and-summarise tree; claims +20% absolute on QuALITY [read, abstract]. |
| Generative Agents (2304.03442) | Reflections synthesised from the memory stream [read, abstract]; trigger and scoring not read. |
| 2026 preprints | PreCoMem 2610.29467 (maintain/profile/correct, soft decay of contradicted facts), BELIEFMEM (belief-revision semantics), MEMOIR 2611.07631, RecMem 2605.16045, others [snippet]. None read in full. |

### Benchmarks (sourced, abstract level)

- Hindsight paper (arXiv 2512.12818 abstract) [read]: LongMemEval 39% to 83.6% with a 20B backbone, 91.4% with a larger one; LoCoMo 89.61% vs 75.78% for the prior open system. Vendor-run; the vendor site claims third-party reproduction, unverified.
- Graphiti/Zep paper (arXiv 2501.13956 abstract) [read]: DMR 94.8% vs MemGPT 93.4%; LongMemEval up to 18.5% relative gain, 90% latency cut. Self-reported.
- Compare only within a paper, not across vendors.

### Recurring patterns

- Keep history; do not overwrite (Hindsight refine, Graphiti `invalid_at`, mem0 keep-both).
- Derived beliefs carry evidence pointers.
- Consolidation runs async or on idle.
- Contradiction check is an LLM call against similar existing items.
- Retrieval-time resolution is replacing write-time merge (mem0 v3, Graphiti temporal filter).
- Standing answers can be deterministic reads (Hindsight mental models).
- Batch LLM rewrites of summaries get deprecated or dropped (Cognee `memify`).

### Risks

- Source-deletion consistency: no page fetched settles what happens to a belief when its evidence is deleted. Largely unknown.
- Private-to-shared leakage through a merged belief is not discussed in any source read; it is a knowhow-specific concern.
- Count of memories grows without a merge step (mem0 v3 community review) [snippet].

---

## Implications for the knowhow plan

All items below are suggestions, not decisions. Phase numbers follow `docs/plans/plan-agent-memory.md`.

### Phase 0 and 1: visibility core (private / org)

- **Agrees.** Server-injected viewer, SQL predicate in every read port, RLS backstop, fail-closed default (shared-memory R5-R7) match the strongest vendor advice: Graphiti says a namespace filter is not authorization; Engram says labels are not enforcement; MindStudio advises database-level enforcement. Knowhow is stricter than every system read, which mostly enforce per container.
- **Agrees.** Record-level private/org visibility is rare in the field (only Collaborative Memory); the leak test as the named deliverable is well placed.
- **Agrees.** `share` as an explicit promotion step with a tripwire re-run (R10, R20) fills a gap: no surveyed system has first-class promotion.
- **Suggestion.** Add to the leak law the specific failure modes seen elsewhere: a missing viewer must not widen scope (mem0 filters, default-user MCP wrappers), and a cursor from one viewer must fail for another (already R8).
- **Suggestion.** Cite the Letta concurrency finding when `share`/overwrite semantics are written: knowhow's owner-only overwrite (R11) avoids the last-writer-wins problem; keep it.
- **Differs / caution.** D6 (admin can delete, not read) has no counterpart in the sources read; treat it as knowhow's own design and test it, not as an industry norm.

### Phase 2: MCP write tools

- **Agrees.** Mandatory write over MCP and a capability on the member credential (D5, OQ2) matches the field, where write auth is coarse. Per-verb tools (`remember`, `share`, `forget`, `my_memories`) follow the common one-verb-per-intent shape.
- **Suggestion.** Do not ship a bulk-wipe or proxy-style tool without a gate. The field's worst cases are Cognee `forget(everything=true)` and `call_tool`, Graphiti `clear_graph`, mem0 `delete_all_memories`. If `forget --all` (plan phase 3) is exposed over MCP, require a confirm argument, and consider MCP elicitation (2026-07-28 revision) once the clients support it; check client support first.
- **Suggestion.** Return structured tool errors with `isError: true` for the read-only-credential refusal so the model can self-correct; set tool annotations (destructive hint on `forget`), knowing clients treat them as untrusted hints. Verify the annotation field names and defaults against the MCP schema first; the notes did not.
- **Suggestion.** Make `remember` idempotent by key (already agent-notes behaviour) and say so in the tool description; no surveyed server dedups free text, so an "unchanged repeat" signal (agent-notes OQ1) would be ahead of the field.
- **Suggestion.** Keep the "retrieved memory is untrusted data" text (R17) and the secret tripwire server-side (R19). The sources show no MCP-side secret scanning elsewhere and rely on prompts, which the poisoning preprints say are not enough.
- **Suggestion.** Since writes are the poisoning channel, keep private-by-default and `share` as the gate (D2, R20); the research supports that choice.
- **Open.** If async indexing is used, `remember` followed immediately by `search` can miss (Hindsight `sync_retain`, Cognee `background`). The plan does not say whether agent-notes writes are visible on return; check and document.

### Phase 3: lifecycle

- **Agrees.** Delete through the existing delete event so chunk and embedding rows go too (plan) matches what Cognee documents explicitly and mem0 does not. The plan's test "expired notes leave no chunk or embedding rows" is the right verification style.
- **Suggestion.** Add a retrieval-level test as well as a row-count test: after `forget` or expiry, a search for the note's text returns nothing, including in cached or derived paths. The sources verify deletion by retrieval, not storage inspection.
- **Suggestion.** Note in the tenant guide that deleted bytes may persist in storage until compaction or backup rotation (Cognee documents this for LanceDB). Check how the knowhow store behaves before claiming GDPR coverage; the sources give no legal answer.
- **Differs.** The field favours soft invalidation (Graphiti, decay papers); the plan uses hard TTL delete for notes. That is simpler and fits curated notes; the research does not argue against it, but if expiry later feeds observations, expiring a note must also remove it from belief evidence (the plan already says this).
- **Suggestion.** Treat wildcard and per-person bulk delete as the dangerous path (mem0 `"*"`): scope `forget --all` strictly to `owner_subject` and test with two members.
- **Gap, no precedent.** Staleness detection for code-anchored notes (the deferred `CheckNoteAnchors`) has no documented precedent in the systems surveyed; keep it deferred and trigger-gated as the plan does.

### Phase 4: admin-panel costing

- **Agrees.** Per-tenant, runtime-read settings are ahead of the field: Hindsight is the closest (global, per-tenant, per-bank hierarchy) but documents no budget or cap at all. Graphiti and the others offer only env-level concurrency.
- **Agrees.** Per-run token cap, cluster-size cap and minimum interval map to Hindsight's consolidation batch size and per-round cap, and Letta's step-based triggers.
- **Suggestion.** Enforce the spend limit inside the job and also expose concurrency (an LLM concurrency cap per stage, as Hindsight does) so a limit can stop a run promptly. LiteLLM-style hierarchical budgets with a reset period and Helicone's cost-based limit (cents, per window) are the nearest models for "amount plus period".
- **Suggestion.** Content-hash skipping of unchanged inputs (Hindsight delta retain) is a cheap saving for observations: skip clusters whose evidence set did not change since the last run. It is not in the plan.
- **Suggestion.** Offer a cheaper model tier choice (already planned) and consider a small-model option for grouping versus belief-writing. Vendors treat this split as normal, but no sourced data says how much it saves.
- **Suggestion.** Record observation spend under its own source label (planned) and show per-run counts; Hindsight and Langfuse expose similar metering. Alerts at a percentage of the limit would be a low-cost addition; Langfuse alerts but does not enforce, so knowhow enforcing is stronger than that.
- **Caution.** Any dollar estimate shown in the panel would be unsourced. No primary cost-per-write figure exists in the notes; derive cost from `llm-usage` records, not from vendor claims.

### Phase 5: observations

- **Agrees.** Derived, never destructive; evidence refs on every belief; a belief with no remaining evidence is deleted; async scheduled job. This matches Hindsight (evidence quotes, proof count, refine not overwrite) and Graphiti's keep-history stance. D8 and the plan sit near the best-documented design.
- **Differs, and worth deciding.** mem0 v3 dropped write-time update/delete and resolves at retrieval instead; Cognee deprecated batch LLM summary rewrites. Both are signals that write-time merging is costly or fragile. Knowhow already ranks current over superseded at search time; consider whether a first release could be retrieval-time only and add observations after measuring duplicate noise. This is a scope suggestion, not a finding from a benchmark.
- **Suggestion.** Keep the visibility rule in the plan (belief from org notes only is org; touching a private note makes it private to that owner). No surveyed source addresses this, so it is knowhow-specific design and deserves the strongest tests, including a law test over observation reads.
- **Suggestion.** Add a mental-model-style read path: Hindsight serves standing answers as plain database reads with no LLM call. If knowhow stores beliefs as documents, reads are already LLM-free; say so in the spec.
- **Suggestion.** Do not claim quality gains from benchmarks. The published numbers (Hindsight, Graphiti) are vendor-run abstract figures on conversational benchmarks, and knowhow's notes are curated engineering facts. Define a knowhow-specific check (for example, duplicate-note reduction or answer-with-evidence rate) before enabling beyond opt-in.
- **Unresolved by sources.** What happens to a belief when its source note is deleted or disputed: the sources do not say. The plan's "drops out on next run; empty evidence deletes the belief" is a reasonable answer; add a test with a disputed note.

### Cross-cutting

- Poisoning preprints argue that the write path and shared stores are the risk. The plan's gate (private default, share with tripwire, dispute notes, untrusted-data framing) is consistent with that. The preprints are abstract-level; do not cite their percentages in knowhow docs without reading them.
- Automatic capture stays out of scope (plan, OQ6); nothing here argues for changing that, and several sources (supermemory guided save, Claude memory-tool docs) lean on human or app review before saving.

---

## Confidence and gaps

**Snippet-only, treat as leads:**
- Zep user-group policies and Enterprise gating; Zep "structural isolation" claim.
- mem0 community MCP wrappers defaulting to a shared user bucket; mem0 v2-to-v3 API change to `filters`; DeepWiki claims about `linked_memory_ids` and chain delete.
- Cognee default-on access control from 0.5.0 and pre-0.5.0 data being unreachable; hackathon report of a legacy delete leaving graph answers.
- Letta sleep-time details, archival eviction, context overflow behaviour, the 5x and 2.5x compute claims (Letta blog returned 403).
- Graphiti per-episode LLM call counts (mirror estimate), `valid_at`/`invalid_at`/`expired_at` field names (a third-party mirror), Zep "92% latency" and "50% token" claims.
- All of LiteLLM budget and rate-limit details (docs not read directly).
- All preprints other than the four abstracts read (Collaborative Memory, Hindsight paper, Graphiti paper, RAPTOR, Generative Agents): MemLeak, 2604.01350, 2605.01970, 2605.15338, 2606.04329, 2607.06595, 2607.14611, FadeMem, Oblivion, FSFM, 2605.08538, SSGM, PreCoMem, BELIEFMEM, MEMOIR, RecMem, A-MEM, and the three cost papers. No leakage, attack-success, decay or cost number from these was verified.
- Engram scope-label statement and Neo4j team-memory setup.

**Read, but a summary of a page, not the page:** all `[read]` items came through WebFetch summaries, so exact wording is paraphrase.

**Unknown after research:**
- Hindsight: access control, visibility, sharing; forget and expiry; observation schema, confidence formula and contradiction rules; dollar cost per retain; whether consolidation knobs are per bank. The researcher read the README and a few developer pages only.
- mem0: org-level sharing; whether delete removes graph memory, embeddings and history; why v3 went ADD-only.
- Graphiti: whether episode delete cascades to derived edges; true default `max_coroutines` (docs conflict).
- Letta: whether memory-block tools are exposed over MCP; current sleep-time cost controls.
- supermemory: `containerTag` on MCP tools; any cross-tag sharing.
- MCP: annotation field names and defaults, OAuth 2.1 details, record-level wording in the authorization spec (not fetched).
- Whether any server dedups repeated free-text writes; any measured over-saving rate.
- GDPR Art. 17 coverage of backups and derived artifacts.
- Dates: most pages state none.
- Cross-vendor benchmark comparison is not valid (vendor-run or self-reported, different setups).

---

## Sources

Systems and docs
- https://github.com/HindsightAI/hindsight
- https://hindsight.ai/oss/developer/mcp-server
- https://hindsight.ai/oss/developer/configuration
- https://hindsight.ai/oss/blog/2026/05/08/how-hindsight-scales
- https://hindsight.vectorize.io/blog/2026/03/18/version-0-4-19 (snippet)
- https://docs.mem0.ai/platform/features/entity-scoped-memory
- https://docs.mem0.ai/core-concepts/memory-operations/delete
- https://docs.mem0.ai/migration/oss-v2-to-v3.md
- https://docs.mem0.ai/migration/platform-v2-to-v3.md (snippet)
- https://docs.mem0.ai/openmemory (snippet)
- https://docs.mem0.ai/api-reference/entities/delete-user (snippet)
- https://docs.mem0.ai/core-concepts/memory-evaluation (snippet)
- https://mem0.ai/research-3
- https://mem0.ai/guide/ai-memory-gdpr-deletion-requests
- https://github.com/mem0ai/mem0-mcp
- https://github.com/mem0ai/mem0/issues/4956 (snippet)
- https://deepwiki.com/mem0ai/mem0/3.7-intelligent-memory-processing (snippet)
- https://help.getzep.com/graphiti/core-concepts/graph-namespacing
- https://help.getzep.com/zep-vs-graphiti (snippet)
- https://help.getzep.com/facts (snippet)
- https://blog.getzep.com/agent-memory-mcp/ (snippet)
- https://blog.getzep.com/why-we-built-a-graph-database-service-for-agent-memory/ (snippet)
- https://blog.getzep.com/beyond-static-knowledge-graphs/ (snippet)
- https://github.com/getzep/graphiti
- https://github.com/getzep/graphiti/tree/main/mcp_server
- https://mintlify.com/getzep/graphiti/concepts/temporal-model (third-party mirror)
- https://zby.github.io/commonplace/sources/graphiti-temporal-knowledge-graph (secondary)
- https://docs.letta.com/guides/agents/multi-agent-shared-memory
- https://docs.letta.com/guides/mcp/overview
- https://docs.letta.com/guides/agents/base-tools (snippet)
- https://docs.letta.com/guides/agents/architectures/memgpt (snippet)
- https://docs.letta.com/guides/agents/architectures/sleeptime/index.md (snippet)
- https://docs.letta.com/guides/agents/sleep-time-agents
- https://www.letta.com/blog/agent-memory (snippet)
- https://letta.com/blog/memory-blocks (snippet)
- https://letta.com/blog/sleep-time-compute (snippet; fetch 403)
- https://docs.cognee.ai/core-concepts/multi-user-mode/permissions-system/overview
- https://docs.cognee.ai/cognee-mcp/mcp-tools
- https://docs.cognee.ai/core-concepts/main-operations/forget
- https://docs.cognee.ai/core-concepts/main-operations/memify (snippet)
- https://docs.cognee.ai/guides/memify-entity-consolidation (snippet)
- https://github.com/topoteretes/cognee
- https://supermemory.ai/docs/concepts/multi-tenancy
- https://supermemory.ai/docs/supermemory-mcp/mcp
- https://github.com/supermemoryai/supermemory
- https://github.com/modelcontextprotocol/servers/tree/main/src/memory
- https://modelcontextprotocol.io/docs/concepts/tools
- https://modelcontextprotocol.io/specification/2025-06-18/server/tools
- https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool
- https://raw.githubusercontent.com/Gentleman-Programming/engram/main/docs/TEAM-USAGE.md (snippet)
- https://neo4j.com/labs/agent-memory/how-to/team-memory-in-your-editor/ (snippet)
- https://docs.litellm.ai/docs/proxy/budgets (snippet)
- https://langfuse.com/docs/model-usage-and-cost
- https://docs.helicone.ai/features/advanced-usage/custom-rate-limits
- https://huggingface.co/blog/lynn-mikami/open-memory-mcp-server (snippet)
- https://mem0.ai/blog/introducing-openmemory-mcp (snippet)

Papers and listings
- https://arxiv.org/abs/2512.12818 (Hindsight; abstract read) and https://aclanthology.org/2026.acl-demo.27/ (snippet)
- https://arxiv.org/abs/2501.13956 (Graphiti/Zep; abstract read)
- https://arxiv.org/abs/2505.18279 (Collaborative Memory; abstract read)
- https://arxiv.org/abs/2304.03442 (Generative Agents; abstract read)
- https://arxiv.org/abs/2401.18059 (RAPTOR; abstract read)
- https://arxiv.org/abs/2502.12110 and https://neurips.cc/virtual/2025/loc/san-diego/poster/119020 (A-MEM; snippet)
- https://arxiv.org/html/2504.13171v1 (Letta sleep-time compute; snippet)
- https://neurips.cc/virtual/2026/169601 (MemLeak; snippet)
- arXiv, all snippet-level: 2604.01350, 2605.01970, 2605.15338, 2606.04329, 2607.06595, 2607.14611, 2601.18642, 2604.00131, 2604.20300, 2605.08538, 2608.28978, 2603.11768, 2606.15903, 2610.29467, 2611.07631 (https://arxiv.org/pdf/2611.07631), 2605.16045 (https://arxiv.org/pdf/2605.16045), 2609.16053 (https://arxiv.org/pdf/2609.16053), 2608.12990, 2603.18718, 2603.04814, 2609.25054, 2609.34227
- https://aclanthology.org/2026.findings-emnlp.576/ (BELIEFMEM; snippet)
- https://kumiho.io/pdfs/kumiho_AI_cognitive_memory_paper.pdf (snippet)
