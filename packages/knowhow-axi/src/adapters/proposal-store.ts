// The local capture-proposal queue: ONE file (0600) in a per-user state dir (0700), atomic write, exclusive lock file,
// size cap. Refuses to read a file that is group/world-accessible, a symlink, or oversized (a planted or tampered
// queue must never be trusted). Holds only already-screened candidate text (domain/redact-candidate.ts runs first).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

import { chmodSync, closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "./queue-fs.js";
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

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function parseItem(i: unknown): Proposal | undefined {
  if (!isRecord(i)) return undefined;
  const id = str(i.id, 8);
  const title = str(i.title, 400);
  const body = str(i.body, 8000);
  if (id === undefined || title === undefined || body === undefined || typeof i.createdAt !== "number" || !Number.isFinite(i.createdAt)) return undefined;
  const repo = str(i.repo, 200);
  const session = str(i.session, 200);
  const warning = str(i.warning, 300);
  return { id, title, body, createdAt: i.createdAt, ...(repo && { repo }), ...(session && { session }), ...(warning && { warning }) };
}

function parseDaily(d: unknown): QueueFile["daily"] {
  const o = isRecord(d) ? d : {};
  return { day: typeof o.day === "string" ? o.day.slice(0, 10) : "", count: typeof o.count === "number" && o.count >= 0 ? o.count : 0 };
}

function parseQueue(text: string): QueueFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ProposalStoreError("corrupt", "the proposal queue is not valid JSON");
  }
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.items)) throw new ProposalStoreError("corrupt", "the proposal queue has an unknown shape");
  const items = (raw.items as unknown[]).map(parseItem).filter((p): p is Proposal => p !== undefined);
  return { version: 1, items, daily: parseDaily(raw.daily) };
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

/**
 * Takes the lock path away from whoever holds it and removes it only if what we took is really stale.
 * Never `rm` by path after a stat: another process may have replaced a stale lock with a fresh one in between.
 * Instead the exact entry is renamed to a private name (atomic), inspected, and put back (`link`, which never overwrites)
 * if it turns out fresh. Residual window: between the rename and the put-back a third process can create a new lock, and then
 * two holders overlap for up to one critical section; the queue file itself stays safe because every write is tmp + atomic rename.
 */
function reapIfStale(lock: string): void {
  const grabbed = `${lock}.reap.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    renameSync(lock, grabbed);
  } catch {
    return; // released or taken meanwhile
  }
  try {
    if (Date.now() - statSync(grabbed).mtimeMs <= LOCK_STALE_MS) {
      try {
        linkSync(grabbed, lock); // we took a fresh lock: give it back
      } catch {
        /* someone created a new lock meanwhile: see the residual window above */
      }
    }
  } catch {
    /* vanished */
  } finally {
    rmSync(grabbed, { force: true });
  }
}

const sameToken = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function withLock<T>(lock: string, run: () => T): Promise<T> {
  const token = randomBytes(8).toString("hex");
  for (let n = 0; ; n++) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      writeSync(fd, token);
      closeSync(fd);
      break;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) reapIfStale(lock);
      } catch {
        /* released meanwhile */
      }
      if (n >= LOCK_TRIES) throw new ProposalStoreError("locked", "the proposal queue is busy; try again");
      await sleep(10 + (n % 5) * 5);
    }
  }
  return runThenRelease(lock, token, run);
}

function runThenRelease<T>(lock: string, token: string, run: () => T): T {
  try {
    return run();
  } finally {
    try {
      if (sameToken(readFileSync(lock, "utf8"), token)) rmSync(lock, { force: true }); // never delete a lock another process now owns
    } catch {
      /* already gone */
    }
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
