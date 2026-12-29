// The local capture-proposal queue: ONE file (0600) in a per-user state dir (0700), atomic write, exclusive lock file,
// size cap. Refuses to read a file that is group/world-accessible, a symlink, or oversized (a planted or tampered
// queue must never be trusted). Holds only already-screened candidate text (domain/redact-candidate.ts runs first).
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { emptyQueue, MAX_FILE_BYTES, sweepExpired, type Proposal, type ProposalStorePort, type QueueFile } from "../domain/proposal.js";

export class ProposalStoreError extends Error {
  constructor(readonly code: "permissions" | "corrupt" | "too_large" | "locked", message: string) {
    super(message);
  }
}

const LOCK_STALE_MS = 10_000;
const LOCK_TRIES = 100;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function defaultQueueDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const xdg = env.XDG_STATE_HOME;
  return path.join(xdg !== undefined && path.isAbsolute(xdg) ? xdg : path.join(home, ".local", "state"), "knowhow-axi");
}

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length <= max ? v : undefined);

function parseQueue(text: string): QueueFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ProposalStoreError("corrupt", "the proposal queue is not valid JSON");
  }
  const o = raw as { version?: unknown; items?: unknown; daily?: unknown };
  if (o === null || typeof o !== "object" || o.version !== 1 || !Array.isArray(o.items)) throw new ProposalStoreError("corrupt", "the proposal queue has an unknown shape");
  const items: Proposal[] = [];
  for (const i of o.items as Array<Record<string, unknown>>) {
    const id = str(i?.id, 8);
    const title = str(i?.title, 400);
    const body = str(i?.body, 8000);
    if (id === undefined || title === undefined || body === undefined || typeof i.createdAt !== "number" || !Number.isFinite(i.createdAt)) continue;
    const repo = str(i.repo, 200);
    const session = str(i.session, 200);
    const warning = str(i.warning, 300);
    items.push({ id, title, body, createdAt: i.createdAt, ...(repo && { repo }), ...(session && { session }), ...(warning && { warning }) });
  }
  const d = o.daily as { day?: unknown; count?: unknown } | undefined;
  return { version: 1, items, daily: { day: typeof d?.day === "string" ? d.day.slice(0, 10) : "", count: typeof d?.count === "number" && d.count >= 0 ? d.count : 0 } };
}

function readQueue(file: string): QueueFile {
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return emptyQueue();
  }
  if (!st.isFile()) throw new ProposalStoreError("permissions", "the proposal queue is not a regular file");
  if ((st.mode & 0o077) !== 0) throw new ProposalStoreError("permissions", "the proposal queue is readable by other users; run: chmod 600 on it or delete it");
  if (st.size > MAX_FILE_BYTES) throw new ProposalStoreError("too_large", "the proposal queue file is too large");
  return parseQueue(readFileSync(file, "utf8"));
}

async function withLock<T>(lock: string, run: () => T): Promise<T> {
  for (let n = 0; ; n++) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
      } catch {
        /* released meanwhile */
      }
      if (n >= LOCK_TRIES) throw new ProposalStoreError("locked", "the proposal queue is busy; try again");
      await sleep(10 + (n % 5) * 5);
    }
  }
  try {
    return run();
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Unexpired items waiting, read-only (no dir, lock or write: session-start must leave nothing behind). 0 on any error or a missing file. */
export function pendingCount(dir: string = defaultQueueDir(), now: number = Date.now()): number {
  try {
    return sweepExpired(readQueue(path.join(dir, "proposals.json")), now).items.length;
  } catch {
    return 0;
  }
}

export function createProposalStore(dir: string = defaultQueueDir()): ProposalStorePort {
  const file = path.join(dir, "proposals.json");
  return {
    async update(fn) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700); // a pre-existing, looser dir is tightened, not trusted
      return withLock(path.join(dir, "proposals.lock"), () => {
        const { queue, result } = fn(readQueue(file));
        const text = JSON.stringify(queue);
        if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw new ProposalStoreError("too_large", "the proposal queue would exceed its size cap");
        const tmp = `${file}.${process.pid}.tmp`;
        rmSync(tmp, { force: true }); // a leftover tmp may carry looser permissions; writeFileSync only applies the mode on create
        writeFileSync(tmp, text, { mode: 0o600, flag: "w" });
        renameSync(tmp, file);
        return result;
      });
    },
  };
}
