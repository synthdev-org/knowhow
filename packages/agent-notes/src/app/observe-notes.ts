// ObserveNotes (spec-shared-memory.md P5-D1..D8; plan-agent-memory.md Phase 5): one per-tenant run of the beliefs job.
// Derived and never destructive: it reads notes, writes and deletes only belief documents (source `agent-beliefs`), never a note.
// Model replies are untrusted data (validated before anything is written). Visibility and owner come from the partition, never from a reply.
import { evidenceFilter, evidenceHash, sameEvidenceHash, beliefSourceId, type EvidenceNote } from "../domain/belief-evidence.js";
import { audienceOf, partitionGroups, ownerOfSourceId, type BeliefGroupCandidate } from "../domain/belief-groups.js";
import { noopObservationMetrics, type ObservationMetrics, type ObservationRunOutcome, type ObservationStage } from "../domain/notes-metrics.js";
import type { BeliefModel, BeliefStore, BudgetGate, CorpusNote, GateRun, GroupDirectory, NoteCorpus, ObservationSettings, ObservationSettingsSource, RunRecorder, StoredBelief } from "../domain/ports.js";
import { MAX_BELIEF_EVIDENCE, renderBelief } from "../domain/render-belief.js";
import { validateBeliefOutput } from "../domain/validate-belief-output.js";
import { DEFAULT_NOTE_CAPS, type NoteCaps } from "../domain/grammar.js";
import type { NoteVisibility } from "../domain/types.js";
import { noopLogger, type NotesLogger } from "./config.js";

export interface ObserveNotesDeps {
  corpus: NoteCorpus;
  beliefs: BeliefStore;
  model: BeliefModel;
  settings: ObservationSettingsSource;
  gate: BudgetGate;
  recorder: RunRecorder;
  metrics?: ObservationMetrics;
  logger?: NotesLogger;
  caps?: NoteCaps;
  /** Which groups still exist (plan-memory-groups.md D6). Absent: group notes never enter a belief (the groups feature is off). */
  groups?: GroupDirectory;
  now?: () => Date;
  /** Monotonic-enough ms clock for the duration metric only. */
  clock?: () => number;
}

export interface ObserveOutcome {
  outcome: ObservationRunOutcome;
  /** Set iff `budget_stopped`: the budget stop reason token. */
  stopReason?: string;
  notesProcessed: number;
  written: number;
  skippedUnchanged: number;
  deleted: number;
  rejected: number;
  llmErrors: number;
}

/** A corpus lookup that must hit; a miss is a bug in the snapshot, not a condition to handle. */
function must<K, V>(m: ReadonlyMap<K, V>, k: K): V {
  const v = m.get(k);
  if (v === undefined) throw new Error("observations: corpus entry missing");
  return v;
}

const PAGE = 200;
const MAX_PAGES = 500;
/** shortcut: a candidate is grouped in batches of this many titles; related notes in different batches are not linked this run. Upgrade when a tenant's note count makes that visible. */
const GROUPING_BATCH = 200;

interface Snapshot {
  /** Notes the corpus returned, before the owner check. */
  total: number;
  notes: CorpusNote[];
  byId: Map<string, CorpusNote>;
  read: Map<string, EvidenceNote>;
  nowMs: number;
  /** Group ids of group notes in the corpus that still exist; a group note of any other group is treated as absent. */
  liveGroups: ReadonlySet<string>;
  /** Live (not expired, not disputed by anyone the audience can see) refs with their updatedAt; audience is `audienceOf(...)`: `org`, an owner uuid or `group:<id>`. */
  live(audience: string): Map<string, string>;
}

/** Whose `Disputes:` header may drop evidence for a belief: org notes always, a private note only for its own owner's belief, a group note only for that group's belief. */
const audienceDisputes = (byId: Map<string, CorpusNote>, audience: string) => (id: string): boolean => {
  const n = byId.get(id);
  if (n?.visibility === "org") return true;
  if (n?.visibility === "group") return audience === `group:${n.groupId}`;
  return audience !== "org" && !audience.startsWith("group:") && ownerOfSourceId(id) === audience;
};

interface Cluster {
  visibility: NoteVisibility;
  ownerUuid?: string;
  groupId?: string;
  refs: string[];
}

function clocksOf(deps: ObserveNotesDeps): { now: () => Date; clock: () => number } {
  return { now: deps.now ?? (() => new Date()), clock: deps.clock ?? Date.now };
}

export class ObserveNotes {
  private readonly metrics: ObservationMetrics;
  private readonly logger: NotesLogger;
  private readonly now: () => Date;
  private readonly clock: () => number;
  private readonly caps: NoteCaps;
  constructor(private readonly deps: ObserveNotesDeps) {
    this.metrics = deps.metrics ?? noopObservationMetrics;
    this.logger = deps.logger ?? noopLogger;
    ({ now: this.now, clock: this.clock } = clocksOf(deps));
    this.caps = deps.caps ?? DEFAULT_NOTE_CAPS;
  }

  async execute(input: { tenantId: string }): Promise<ObserveOutcome> {
    const started = this.clock();
    const out: ObserveOutcome = { outcome: "completed", notesProcessed: 0, written: 0, skippedUnchanged: 0, deleted: 0, rejected: 0, llmErrors: 0 };
    const at = this.now();
    let stopReason = "completed";
    const ctx = { stage: "settings" as ObservationStage };
    try {
      const settings = await this.deps.settings.resolve(input.tenantId);
      if (!settings.enabled) return await this.skipped(input.tenantId, at, out, "skipped_disabled", ctx);
      if (settings.lastRunAt !== null && at.getTime() - settings.lastRunAt.getTime() < settings.minIntervalMinutes * 60_000) return await this.skipped(input.tenantId, at, out, "skipped_interval", ctx);
      const gate = this.deps.gate.begin(input.tenantId, settings);
      await this.run(input.tenantId, settings, gate, at.getTime(), out, ctx);
      if (gate.stopReason !== null) {
        out.outcome = "budget_stopped";
        out.stopReason = gate.stopReason;
        stopReason = gate.stopReason;
      }
    } catch (error) {
      out.outcome = "error";
      stopReason = "error";
      this.metrics.stageError(ctx.stage);
      this.logger.warn("observations.run_failed", { tenantId: input.tenantId, stage: ctx.stage, errorClass: error instanceof Error ? error.name : "unknown" });
    }
    await this.finish(input.tenantId, at, started, out, stopReason);
    return out;
  }

  private async finish(tenantId: string, at: Date, started: number, out: ObserveOutcome, stopReason: string): Promise<void> {
    const durationMs = this.clock() - started;
    this.metrics.run(out.outcome);
    this.metrics.duration(durationMs / 1000, out.outcome);
    // INFO only when the run changed or refused something, so idle tenants do not fill the log.
    const noteworthy = out.written + out.deleted + out.rejected + out.llmErrors > 0;
    const summary = { tenantId: tenantId, outcome: out.outcome, stopReason, notesProcessed: out.notesProcessed, written: out.written, skippedUnchanged: out.skippedUnchanged, deleted: out.deleted, rejected: out.rejected, llmErrors: out.llmErrors, durationMs };
    if (noteworthy) this.logger.info("observations.run_summary", summary);
    else this.logger.debug?.("observations.run_summary", summary);
    try {
      // An errored run is not recorded: stamping lastRunAt would block the retry for a whole interval while stale beliefs remain.
      if (out.outcome !== "error") await this.deps.recorder.recordRun(tenantId, { at, stopReason, notesProcessed: out.notesProcessed });
    } catch (error) {
      this.metrics.stageError("recorder");
      this.logger.warn("observations.record_run_failed", { tenantId: tenantId, errorClass: error instanceof Error ? error.name : "unknown" });
    }
  }

  /**
   * A skip makes no run: nothing is recorded, so `lastRunAt` keeps measuring the last real run. It still does a delete-only pass
   * (no model call, no write), so a forgotten, disputed or expired note leaves its belief even while the job is off or inside its interval.
   */
  private async skipped(tenantId: string, at: Date, out: ObserveOutcome, outcome: "skipped_disabled" | "skipped_interval", ctx: { stage: ObservationStage }): Promise<ObserveOutcome> {
    this.metrics.run(outcome);
    const res = { ...out, outcome };
    try {
      ctx.stage = "beliefs_list";
      const stored = await this.deps.beliefs.list(tenantId);
      if (stored.length === 0) return res;
      const snap = await this.snapshot(tenantId, at.getTime(), ctx);
      ctx.stage = "delete";
      for (const b of stored) {
        if (this.isValid(b, snap)) continue; // an edited-but-intact belief waits for a real run to rewrite it
        await this.dropBelief(tenantId, b, snap, at.getTime(), res);
      }
    } catch (error) {
      this.metrics.stageError(ctx.stage);
      this.logger.warn("observations.cleanup_failed", { tenantId, stage: ctx.stage, errorClass: error instanceof Error ? error.name : "unknown" });
    }
    return res;
  }

  /** The corpus as the run sees it. Notes whose stored owner contradicts their source id are dropped (fail closed): they count as absent everywhere. */
  private async snapshot(tenantId: string, nowMs: number, ctx: { stage: ObservationStage }): Promise<Snapshot> {
    ctx.stage = "corpus";
    const all = await this.readCorpus(tenantId);
    // plan-memory-groups.md D6: a group note enters only a belief of its own group. One whose group is gone (or whose group id is missing) is absent
    // everywhere, so a stored belief resting on it loses its evidence. A directory failure throws: never read as "gone" (that would delete beliefs).
    const liveGroups = await this.existingGroups(tenantId, all);
    const notes = all
      .filter((n) => n.visibility !== "group" || (n.groupId !== undefined && liveGroups.has(n.groupId)))
      .filter((n) => n.visibility !== "private" || n.ownerSubject === undefined || n.ownerSubject === `user:${ownerOfSourceId(n.sourceId)}`);
    const byId = new Map(notes.map((n) => [n.sourceId, n]));
    const read = new Map<string, EvidenceNote>(notes.map((n) => [n.sourceId, { updatedAt: n.updatedAt, content: n.content, ...(n.expiresAt !== undefined && { expiresAt: n.expiresAt }) }]));
    const lives = new Map<string, Map<string, string>>();
    return {
      total: all.length, notes, byId, read, nowMs, liveGroups,
      live: (audience) => {
        let m = lives.get(audience);
        if (m === undefined) {
          m = new Map(evidenceFilter([...byId.keys()], read, nowMs, audienceDisputes(byId, audience)).kept.map((k) => [k.sourceId, k.updatedAt]));
          lives.set(audience, m);
        }
        return m;
      },
    };
  }

  private async existingGroups(tenantId: string, all: readonly CorpusNote[]): Promise<ReadonlySet<string>> {
    const ids = [...new Set(all.flatMap((n) => (n.visibility === "group" && n.groupId !== undefined ? [n.groupId] : [])))];
    return ids.length === 0 || this.deps.groups === undefined ? new Set() : await this.deps.groups.existing(tenantId, ids);
  }

  private async dropBelief(tenantId: string, b: StoredBelief, snap: Snapshot, nowMs: number, out: ObserveOutcome): Promise<void> {
    this.countDrops(b, snap, nowMs);
    await this.deps.beliefs.delete(tenantId, b.sourceId);
    out.deleted++;
    this.metrics.group("deleted");
  }

  private async readCorpus(tenantId: string): Promise<CorpusNote[]> {
    const all: CorpusNote[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.deps.corpus.list(tenantId, { limit: PAGE, ...(cursor !== undefined && { cursor }) });
      all.push(...r.items);
      if (!r.hasMore || r.cursor === undefined || r.cursor === cursor) return all;
      cursor = r.cursor;
    }
    this.logger.warn("observations.corpus_page_guard", { tenantId, pages: MAX_PAGES, notes: all.length });
    throw new Error("note corpus did not terminate");
  }

  /** Beliefs still valid against the current notes stay; they claim their refs so those are not regrouped. */
  private claimUnchanged(stored: StoredBelief[], snap: Snapshot, out: ObserveOutcome): { keep: Set<string>; claimed: Map<string, Set<string>> } {
    const keep = new Set<string>();
    const claimed = new Map<string, Set<string>>();
    for (const b of stored) {
      if (!this.isValid(b, snap) || !this.hashMatches(b, snap)) continue;
      keep.add(b.sourceId);
      const audience = audienceOf(b);
      const set = claimed.get(audience) ?? new Set<string>();
      for (const r of b.evidenceRefs) set.add(r);
      claimed.set(audience, set);
      out.skippedUnchanged++;
      this.metrics.group("skipped_unchanged");
    }
    return { keep, claimed };
  }

  private async run(tenantId: string, s: ObservationSettings, gate: GateRun, nowMs: number, out: ObserveOutcome, ctx: { stage: ObservationStage }): Promise<void> {
    const snap = await this.snapshot(tenantId, nowMs, ctx);
    out.notesProcessed = snap.total;
    this.metrics.corpusSize(snap.total);
    const candidates = partitionGroups(snap.notes).map((c) => ({ ...c, notes: c.notes.filter((n) => snap.live(audienceOf(c)).has(n.sourceId)) }));

    ctx.stage = "beliefs_list";
    const stored = await this.deps.beliefs.list(tenantId);
    ctx.stage = "grouping";
    const { keep, claimed } = this.claimUnchanged(stored, snap, out);
    const storedById = new Map(stored.map((b) => [b.sourceId, b]));

    const clusters: Cluster[] = [];
    await this.pool(candidates.flatMap((c) => this.batches(c, claimed)), s.llmConcurrency, async (batch) => {
      clusters.push(...(await this.group(tenantId, gate, batch, s, snap.byId, out)));
    });

    await this.pool(clusters, s.llmConcurrency, async (cluster) => {
      const sourceId = beliefSourceId(audienceOf(cluster), cluster.refs);
      const liveItems = snap.live(audienceOf(cluster));
      const hash = evidenceHash(cluster.refs.map((r) => ({ sourceId: r, updatedAt: must(liveItems, r) })));
      if (sameEvidenceHash(storedById.get(sourceId)?.evidenceHash, hash)) {
        keep.add(sourceId);
        out.skippedUnchanged++;
        this.metrics.group("skipped_unchanged");
        return;
      }
      ctx.stage = "upsert";
      if (await this.write(tenantId, gate, cluster, sourceId, hash, snap.byId, out)) keep.add(sourceId);
    });

    ctx.stage = "delete";
    // Only lost evidence deletes. A belief whose notes are all still live but edited survives a budget stop, an LLM error or a rejected reply until its rewrite lands.
    const incomplete = gate.stopReason !== null || out.llmErrors > 0 || out.rejected > 0;
    for (const b of stored) {
      if (keep.has(b.sourceId) || (incomplete && this.isValid(b, snap))) continue;
      await this.dropBelief(tenantId, b, snap, nowMs, out);
    }
  }

  /** The belief's evidence is all live (for its audience), in the right visibility class, and a private belief still rests on a private note of its owner (not merely any note the owner has: a belief whose own private notes were all shared has nothing private left). A group belief needs its group alive and at least one note still in it. */
  private isValid(b: StoredBelief, snap: Snapshot): boolean {
    if (this.groupGone(b, snap)) return false;
    const live = snap.live(audienceOf(b));
    if (b.evidenceRefs.length === 0 || !b.evidenceRefs.every((r) => live.has(r))) return false;
    if (b.evidenceRefs.some((r) => this.visibilityChanged(b, must(snap.byId, r), r))) return false;
    if (b.visibility === "private") return b.ownerUuid !== undefined && this.privateEvidence(b, snap);
    return b.visibility !== "group" || this.groupEvidence(b, snap);
  }

  /** A group belief whose group no longer exists. */
  private groupGone(b: StoredBelief, snap: Snapshot): boolean {
    return b.visibility === "group" && (b.groupId === undefined || !snap.liveGroups.has(b.groupId));
  }

  /** An evidence note that is still a private note of the belief's owner (a missing note is not). */
  private privateEvidence(b: StoredBelief, snap: Snapshot): boolean {
    return b.evidenceRefs.some((id) => snap.byId.get(id)?.visibility === "private" && ownerOfSourceId(id) === b.ownerUuid);
  }

  /** An evidence note that is still a note of the belief's group. */
  private groupEvidence(b: StoredBelief, snap: Snapshot): boolean {
    return b.evidenceRefs.some((id) => {
      const n = snap.byId.get(id);
      return n?.visibility === "group" && n.groupId === b.groupId;
    });
  }

  /** Unchanged since it was written. */
  private hashMatches(b: StoredBelief, snap: Snapshot): boolean {
    const live = snap.live(audienceOf(b));
    return evidenceHash(b.evidenceRefs.map((r) => ({ sourceId: r, updatedAt: must(live, r) }))) === b.evidenceHash;
  }

  /**
   * The intersection rule (D6): an org belief rests on org notes only; a group belief on org notes and notes of ITS group only; a private belief on
   * org notes and its owner's own private notes only (never a group note, never another owner's private note).
   */
  private visibilityChanged(b: StoredBelief, n: CorpusNote, ref: string): boolean {
    if (b.visibility === "org") return n.visibility !== "org";
    if (b.visibility === "group") return n.visibility === "private" || (n.visibility === "group" && n.groupId !== b.groupId);
    return n.visibility === "group" || (n.visibility === "private" && ownerOfSourceId(ref) !== b.ownerUuid);
  }

  /** One count per (belief, evidence note) at the moment the belief is removed, so the counter answers how many beliefs lost evidence. */
  private countDrops(b: StoredBelief, snap: Snapshot, nowMs: number): void {
    if (this.groupGone(b, snap)) {
      this.metrics.evidenceDropped("group_gone", 1); // one count: its notes are absent because the group is, not individually forgotten
      return;
    }
    const live = snap.live(audienceOf(b));
    const r = evidenceFilter(b.evidenceRefs, snap.read, nowMs, audienceDisputes(snap.byId, audienceOf(b)));
    for (const [reason, count] of Object.entries(r.dropped)) if (count > 0) this.metrics.evidenceDropped(reason as "forgotten", count);
    const changed = b.evidenceRefs.filter((ref) => live.has(ref) && this.visibilityChanged(b, must(snap.byId, ref), ref)).length;
    if (changed > 0) this.metrics.evidenceDropped("visibility_changed", changed);
    this.countAudienceLoss(b, snap);
  }

  /** The belief's own audience (its private owner, its group) no longer has any evidence note. */
  private countAudienceLoss(b: StoredBelief, snap: Snapshot): void {
    if (b.visibility === "private" && !this.privateEvidence(b, snap)) this.metrics.evidenceDropped("owner_gone", 1);
    if (b.visibility === "group" && !this.groupEvidence(b, snap)) this.metrics.evidenceDropped("group_gone", 1);
  }

  /** Candidate pools minus refs an unchanged belief already covers, cut into grouping batches. A private batch needs a private note. */
  private batches(c: BeliefGroupCandidate, claimed: Map<string, Set<string>>): BeliefGroupCandidate[] {
    const done = claimed.get(audienceOf(c)) ?? new Set<string>();
    const pool = c.notes.filter((n) => !done.has(n.sourceId));
    const out: BeliefGroupCandidate[] = [];
    for (let i = 0; i < pool.length; i += GROUPING_BATCH) {
      const notes = pool.slice(i, i + GROUPING_BATCH);
      if (notes.length < 2) continue;
      if (c.visibility === "org") out.push({ visibility: "org", notes });
      else if (c.visibility === "group") {
        if (notes.some((n) => n.visibility === "group")) out.push({ visibility: "group", groupId: c.groupId, notes });
      } else if (notes.some((n) => n.visibility === "private")) out.push({ visibility: "private", ownerUuid: c.ownerUuid, notes });
    }
    return out;
  }

  private async group(tenantId: string, gate: GateRun, batch: BeliefGroupCandidate, s: ObservationSettings, byId: Map<string, CorpusNote>, out: ObserveOutcome): Promise<Cluster[]> {
    const input = { visibility: batch.visibility, notes: batch.notes.map((n) => ({ ref: n.sourceId, title: must(byId, n.sourceId).title })) };
    let reply;
    try {
      reply = await gate.run(() => this.deps.model.group(input));
    } catch {
      out.llmErrors++;
      return [];
    }
    if (!reply.ran) return [];
    const parsed = parseClusters(reply.value.output, new Set(batch.notes.map((n) => n.sourceId)));
    if (parsed === null) {
      out.rejected++;
      this.metrics.rejected("schema");
      this.metrics.group("rejected");
      this.logger.warn("observations.reply_rejected", { tenantId, callSite: "observations_grouping", reason: "schema", visibility: batch.visibility, groupSize: batch.notes.length });
      return [];
    }
    // The notes that make a batch non-org: a private batch needs one private note, a group batch one group note.
    const ownIds = new Set(batch.notes.filter((n) => n.visibility === batch.visibility).map((n) => n.sourceId));
    const cap = Math.min(s.clusterSizeCap, MAX_BELIEF_EVIDENCE);
    const clusters: Cluster[] = [];
    for (const refs of parsed) {
      const cut = this.acceptRefs(tenantId, batch, refs, ownIds, cap);
      if (cut === null) continue;
      clusters.push({ visibility: batch.visibility, ...(batch.ownerUuid !== undefined && { ownerUuid: batch.ownerUuid }), ...(batch.visibility === "group" && { groupId: batch.groupId }), refs: cut.sort() });
    }
    return clusters;
  }

  /** The capped refs of one proposed cluster, or null when it is too small or breaks the visibility partition. */
  private acceptRefs(tenantId: string, batch: BeliefGroupCandidate, refs: string[], ownIds: Set<string>, cap: number): string[] | null {
    const cut = refs.slice(0, cap);
    if (cut.length < refs.length) this.metrics.group("truncated");
    if (cut.length < 2) {
      this.metrics.group("discarded");
      return null;
    }
    if (batch.visibility !== "org" && !cut.some((r) => ownIds.has(r))) {
      // The model broke the visibility partition: a model-misbehaviour or bug signal.
      this.metrics.group("refused_visibility");
      this.logger.warn("observations.group_refused", { tenantId, visibility: batch.visibility, groupSize: cut.length });
      return null;
    }
    return cut;
  }

  private async write(tenantId: string, gate: GateRun, c: Cluster, sourceId: string, hash: string, byId: Map<string, CorpusNote>, out: ObserveOutcome): Promise<boolean> {
    const input = { visibility: c.visibility, notes: c.refs.map((r) => ({ ref: r, title: must(byId, r).title, content: must(byId, r).content })) };
    let reply;
    try {
      reply = await gate.run(() => this.deps.model.write(input));
    } catch {
      out.llmErrors++;
      return false;
    }
    if (!reply.ran) return false;
    const v = validateBeliefOutput(reply.value.output, new Set(c.refs), this.caps);
    const reject = (reason: Parameters<ObservationMetrics["rejected"]>[0]): false => {
      out.rejected++;
      this.metrics.rejected(reason);
      this.metrics.group("rejected");
      // Never the reply text, refs or titles: a rejection is a security event, not a place to echo the payload.
      this.logger.warn("observations.reply_rejected", { tenantId, callSite: "observations_belief", reason, visibility: c.visibility, groupSize: c.refs.length });
      return false;
    };
    if (!v.ok) return reject(v.reason);
    // Derived-From means the group the belief was built from, not only the refs the model cited (the cited list is validated as a subset, then dropped).
    // The group's refs are the stored evidence (what the belief was built from), so any change in the group invalidates it.
    const doc = renderBelief({ title: v.value.title, body: v.value.body, visibility: c.visibility, evidenceRefs: c.refs, evidenceHash: hash });
    if (!doc.ok) return reject("size");
    await this.deps.beliefs.upsert(tenantId, { sourceId, title: doc.value.title, content: doc.value.content, visibility: c.visibility, ...(c.ownerUuid !== undefined && { ownerUuid: c.ownerUuid }), ...(c.groupId !== undefined && { groupId: c.groupId }) });
    out.written++;
    this.metrics.group("written");
    return true;
  }

  private async pool<T>(items: readonly T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
    const it = items[Symbol.iterator]();
    const worker = async (): Promise<void> => {
      for (let r = it.next(); r.done !== true; r = it.next()) await fn(r.value);
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
  }
}

/** The reply as an object: a string is parsed (bounded), anything but a plain object is null. */
function replyObject(raw: unknown): Record<string, unknown> | null {
  let v: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > 200_000) return null;
    try { v = JSON.parse(raw); } catch { return null; }
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

/** `{"clusters": [[ref, ...], ...]}` as a string or a value. Unknown refs or any other shape reject the whole reply; a ref already placed in an earlier cluster is skipped. */
function parseClusters(raw: unknown, allowed: ReadonlySet<string>): string[][] | null {
  const o = replyObject(raw);
  if (o === null || Object.keys(o).some((k) => k !== "clusters") || !Array.isArray(o.clusters)) return null;
  const used = new Set<string>();
  const out: string[][] = [];
  for (const c of o.clusters) {
    if (!Array.isArray(c) || !c.every((r) => typeof r === "string" && allowed.has(r))) return null;
    const fresh = [...new Set(c as string[])].filter((r) => !used.has(r));
    for (const r of fresh) used.add(r);
    out.push(fresh);
  }
  return out;
}
