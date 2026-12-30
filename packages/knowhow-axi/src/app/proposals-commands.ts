// `propose` and `proposals list|show|edit|reject|accept` (docs/plans/plan-memory-auto-capture.md Phase 1).
// `propose` and everything but `accept` never touch the network. `accept` is the ONLY path off the machine and it
// goes through the ordinary `remember` command (private by default, server tripwire, quotas, unverified marking).
import { encodeToon } from "../adapters/toon-encoding.js";
import { exitCodeFor } from "../domain/exit-codes.js";
import { MAX_BODY_CHARS, MAX_TITLE_CHARS, PREVIEW_CHARS, admit, captureKey, sweepExpired, type Proposal, type ProposalStorePort, type QueueFile } from "../domain/proposal.js";
import { screenCandidate } from "../domain/redact-candidate.js";
import { fenceUntrusted } from "../domain/untrusted-fence.js";
import { executeRemember, type CommandResult, type NotesCommandDeps, type NotesRenderOptions } from "./notes-commands.js";

export interface ProposeArgs {
  title: string;
  body: { kind: "inline"; text: string } | { kind: "stdin" };
  repo?: string;
  session?: string;
}

export type ProposalsArgs =
  | { action: "list" }
  | { action: "show" | "reject"; id: string }
  | { action: "edit"; id: string; title?: string; body?: string }
  | { action: "accept"; id: string; ttlDays?: number; noSimilar: boolean };

export interface ProposalsDeps {
  store: ProposalStorePort;
  now: () => number;
  newId: () => string;
  readStdin: () => Promise<string>;
  /** The human at the keyboard. `accept` is the only user; there is no flag or env bypass (an agent must not approve its own proposals). */
  human: { interactive: () => boolean; ask: (prompt: string) => Promise<string> };
  /** Built lazily and only after a human confirmed; every other action must never call it. */
  notes: () => NotesCommandDeps;
}

const render = (body: Record<string, unknown>, o: NotesRenderOptions): string => (o.json ? JSON.stringify(body, null, 2) : encodeToon(body));
const out = (body: Record<string, unknown>, o: NotesRenderOptions, exitCode = exitCodeFor("SUCCESS")): CommandResult => ({ exitCode, stdout: render(body, o) });
const fail = (code: string, message: string, o: NotesRenderOptions, exitKind: "INVALID_ARGUMENT" | "NOT_FOUND" = "INVALID_ARGUMENT", next: string[] = []): CommandResult => ({
  exitCode: exitCodeFor(exitKind),
  stdout: render({ status: "error", error_code: code, message, suggested_next: next }, o),
  stderr: `knowhow-axi: ${message}`,
});

const age = (p: Proposal, now: number): number => Math.floor((now - p.createdAt) / 86_400_000);
const preview = (p: Proposal): string => `${p.title} :: ${p.body}`.replace(/\s+/g, " ").slice(0, PREVIEW_CHARS);

type Kept = Extract<ReturnType<typeof screenCandidate>, { kind: "keep" }>;
const candidateOf = (args: ProposeArgs, k: Kept): Omit<Proposal, "id" | "createdAt"> => ({
  title: k.title,
  body: k.body,
  ...(args.repo && { repo: args.repo }),
  ...(args.session && { session: args.session }),
  ...(k.warning && { warning: k.warning }),
});

const tooLong = (title: string, body: string): boolean => [...title].length > MAX_TITLE_CHARS || [...body].length > MAX_BODY_CHARS;

function invalidProposal(title: string, body: string, options: NotesRenderOptions): CommandResult | undefined {
  if (title === "" || body === "") return fail("validation", "a proposal needs a non-empty --title and body", options);
  if (tooLong(title, body)) return fail("too_long", `title is at most ${MAX_TITLE_CHARS} and body at most ${MAX_BODY_CHARS} characters`, options);
  return undefined;
}

export async function executePropose(args: ProposeArgs, deps: ProposalsDeps, options: NotesRenderOptions = {}): Promise<CommandResult> {
  const text = args.body.kind === "inline" ? args.body.text : await deps.readStdin();
  const title = args.title.trim();
  const body = text.trim();
  const invalid = invalidProposal(title, body, options);
  if (invalid) return invalid;

  const screened = screenCandidate(title, body);
  if (screened.kind === "drop") {
    // Kind names only, never any of the text.
    return out({ status: "dropped", reason: screened.reason, kinds: screened.detail, suggested_next: ["rewrite the learning without the flagged content and propose again"] }, options, exitCodeFor("INVALID_ARGUMENT"));
  }
  const now = deps.now();
  const candidate = candidateOf(args, screened);
  const outcome = await deps.store.update((q) => {
    const r = admit(q, candidate, now, deps.newId);
    return { queue: r.queue, result: r.outcome };
  });
  if (outcome.status === "session_cap" || outcome.status === "day_cap") {
    return out({ status: "not_queued", reason: outcome.status, suggested_next: ["knowhow-axi proposals  (review what is waiting)"] }, options, exitCodeFor("INVALID_ARGUMENT"));
  }
  return out(
    {
      status: outcome.status === "queued" ? "queued" : "already_queued",
      id: outcome.id,
      ...(screened.warning && { warning: screened.warning }),
      suggested_next: [`knowhow-axi proposals show ${outcome.id}`],
    },
    options,
  );
}

async function sweepAnd<T>(deps: ProposalsDeps, fn: (q: QueueFile, now: number) => { queue: QueueFile; result: T }): Promise<T> {
  const now = deps.now();
  return deps.store.update((q) => fn(sweepExpired(q, now), now));
}

const itemOf = (q: QueueFile, id: string): Proposal | undefined => q.items.find((p) => p.id === id);
const missing = (id: string, o: NotesRenderOptions): CommandResult => fail("not_found", `no proposal ${id} (it may have expired or been removed)`, o, "NOT_FOUND", ["knowhow-axi proposals"]);

function shown(p: Proposal, now: number): Record<string, unknown> {
  return {
    id: p.id,
    ...(p.repo && { repo: p.repo }),
    age_days: age(p, now),
    ...(p.warning && { warning: p.warning }),
    proposal_untrusted: fenceUntrusted([JSON.stringify({ title: p.title, body: p.body })]),
  };
}

async function listProposals(deps: ProposalsDeps, options: NotesRenderOptions): Promise<CommandResult> {
  const { items, now } = await sweepAnd(deps, (q, n) => ({ queue: q, result: { items: q.items, now: n } }));
  return out({
    count: items.length,
    ...(items.length > 0 && { items_untrusted: fenceUntrusted(items.map((p) => JSON.stringify({ id: p.id, ...(p.repo && { repo: p.repo }), age_days: age(p, now), ...(p.warning && { warning: true }), preview: preview(p) }))) }),
    suggested_next: items.length > 0 ? [`knowhow-axi proposals show ${items[0]?.id ?? ""}`] : [],
  }, options);
}

async function rejectProposal(id: string, deps: ProposalsDeps, options: NotesRenderOptions): Promise<CommandResult> {
  const found = await sweepAnd(deps, (q) => ({ queue: { ...q, items: q.items.filter((p) => p.id !== id) }, result: itemOf(q, id) !== undefined }));
  return found ? out({ status: "rejected", id, suggested_next: ["knowhow-axi proposals"] }, options) : missing(id, options);
}

async function showProposal(id: string, deps: ProposalsDeps, options: NotesRenderOptions): Promise<CommandResult> {
  const r = await sweepAnd(deps, (q, now) => ({ queue: q, result: { p: itemOf(q, id), now } }));
  if (r.p === undefined) return missing(id, options);
  return out({ ...shown(r.p, r.now), suggested_next: ["tell the member this is waiting for their review in a terminal (`knowhow-axi proposals`)", `knowhow-axi proposals edit ${r.p.id} --body <text>`, `knowhow-axi proposals reject ${r.p.id}`] }, options);
}

export function executeProposals(args: ProposalsArgs, deps: ProposalsDeps, options: NotesRenderOptions = {}): Promise<CommandResult> {
  switch (args.action) {
    case "list":
      return listProposals(deps, options);
    case "reject":
      return rejectProposal(args.id, deps, options);
    case "show":
      return showProposal(args.id, deps, options);
    case "edit":
      return editProposal(args, deps, options);
    case "accept":
      return acceptProposal(args, deps, options);
  }
}

async function editProposal(args: Extract<ProposalsArgs, { action: "edit" }>, deps: ProposalsDeps, options: NotesRenderOptions): Promise<CommandResult> {
  if (args.title === undefined && args.body === undefined) return fail("validation", "edit needs --title and/or --body", options);
  type R = { kind: "missing" } | { kind: "bad"; message: string } | { kind: "dropped"; reason: string; detail: string[] } | { kind: "ok"; p: Proposal };
  const r = await sweepAnd<R>(deps, (q) => {
    const cur = itemOf(q, args.id);
    if (cur === undefined) return { queue: q, result: { kind: "missing" } };
    const title = (args.title ?? cur.title).trim();
    const body = (args.body ?? cur.body).trim();
    if (title === "" || body === "" || tooLong(title, body)) return { queue: q, result: { kind: "bad", message: "empty or too long" } };
    const s = screenCandidate(title, body); // edits are re-screened exactly like a new candidate
    if (s.kind === "drop") return { queue: q, result: { kind: "dropped", reason: s.reason, detail: s.detail } };
    const { warning: _old, ...rest } = cur;
    const next: Proposal = { ...rest, title: s.title, body: s.body, ...(s.warning && { warning: s.warning }) };
    return { queue: { ...q, items: q.items.map((p) => (p.id === cur.id ? next : p)) }, result: { kind: "ok", p: next } };
  });
  if (r.kind === "missing") return missing(args.id, options);
  if (r.kind === "bad") return fail("validation", `the edited text is ${r.message}`, options);
  if (r.kind === "dropped") return out({ status: "dropped", reason: r.reason, kinds: r.detail, note: "the proposal is unchanged" }, options, exitCodeFor("INVALID_ARGUMENT"));
  return out({ status: "edited", id: r.p.id, ...(r.p.warning && { warning: r.p.warning }), suggested_next: [`knowhow-axi proposals show ${r.p.id}`] }, options);
}

async function acceptProposal(args: Extract<ProposalsArgs, { action: "accept" }>, deps: ProposalsDeps, options: NotesRenderOptions): Promise<CommandResult> {
  const r = await sweepAnd(deps, (q, now) => ({ queue: q, result: { p: itemOf(q, args.id), now } }));
  if (r.p === undefined) return missing(args.id, options);
  const p = r.p;
  // Human gate: stdin and stdout must be a terminal and the member types the id. Nothing is sent otherwise.
  if (!deps.human.interactive()) {
    return fail("needs_human", "accept needs a person at a terminal (stdin and stdout must be a TTY); it cannot run from an agent or a pipe", options, "INVALID_ARGUMENT", ["tell the member to review their proposals in a terminal (`knowhow-axi proposals`)"]);
  }
  const answer = await deps.human.ask(`${shown(p, r.now).proposal_untrusted as string}\nKey: ${captureKey(p)}${p.warning ? `\nWarning: ${p.warning}` : ""}\nThis saves a PRIVATE note. Type the id (${p.id}) to confirm, anything else cancels: `);
  if (answer.trim() !== p.id) return out({ status: "cancelled", id: p.id }, options, exitCodeFor("INVALID_ARGUMENT"));
  const s = screenCandidate(p.title, p.body); // the file is user-writable: re-screen what is about to leave the machine
  if (s.kind === "drop") return out({ status: "dropped", reason: s.reason, kinds: s.detail, note: "the stored proposal no longer passes screening; reject it" }, options, exitCodeFor("INVALID_ARGUMENT"));
  const result = await executeRemember(
    // `visibility` is deliberately never set: the server default (private) applies.
    { key: captureKey(p), title: s.title, body: { kind: "inline", text: s.body }, ...(p.repo && { repo: p.repo }), tags: [], paths: [], noCommit: false, disputes: [], noSimilar: args.noSimilar, ...(args.ttlDays !== undefined && { ttlDays: args.ttlDays }) },
    deps.notes(),
    options,
  );
  if (result.exitCode === 0) await sweepAnd(deps, (q) => ({ queue: { ...q, items: q.items.filter((x) => x.id !== p.id) }, result: undefined }));
  return result;
}
