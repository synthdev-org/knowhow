// Host-side sink for the optional directory port (plan-memory-groups.md G5). Pull model: after a successful SSO sign-in the host asks
// the plugin for the user's directory groups and applies the answer to `source = 'directory'` rows only. Fail closed everywhere: a
// throw, timeout, `ok: false` or malformed answer changes NOTHING (it never adds a membership; old rows lapse by the staleness limit).
// `execute` never throws, so a directory outage can never block a sign-in.
import type { GroupDirectoryPort } from "@knowhow/tier1-ports";

import { MAX_GROUP_NAME_LENGTH, resolveMaxGroupsPerMember } from "../domain/group.js";
import type { GroupRepository } from "../domain/group-repository.js";
import type { UserRepository } from "../domain/user-repository.js";

export const DIRECTORY_SYNC_OUTCOMES = ["synced", "unavailable", "timeout", "malformed", "error", "skipped_inactive"] as const;
export type DirectorySyncOutcome = (typeof DIRECTORY_SYNC_OUTCOMES)[number];
export const DEFAULT_DIRECTORY_TIMEOUT_MS = 3000;
export const MAX_DIRECTORY_GROUPS = 200;
const MAX_EXTERNAL_ID_LENGTH = 200;
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface SyncDirectoryGroupsDeps {
  directory: GroupDirectoryPort;
  groups: Pick<GroupRepository, "applyDirectorySnapshot">;
  userRepository: Pick<UserRepository, "findById">;
  maxGroupsPerMember?: number;
  timeoutMs?: number;
  /** `accounts_group_directory_sync_total{outcome}`: closed enum, no tenant/user/group label. */
  outcome?: (outcome: DirectorySyncOutcome) => void;
  /** `accounts_group_changes_total{op, source: "directory"}`. */
  changed?: (op: "member_add" | "member_remove") => void;
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

interface DirectoryGroup {
  externalId: string;
  name: string;
}

function parseName(rawName: unknown): string | null {
  if (typeof rawName !== "string") return null;
  const name = rawName.trim();
  return name.length < 1 || name.length > MAX_GROUP_NAME_LENGTH || CONTROL.test(name) ? null : name;
}

function parseEntry(g: unknown): DirectoryGroup | null {
  if (g === null || typeof g !== "object") return null;
  const id: unknown = Reflect.get(g, "externalId");
  const name = parseName(Reflect.get(g, "name"));
  if (typeof id !== "string" || id.length < 1 || id.length > MAX_EXTERNAL_ID_LENGTH || name === null) return null;
  return { externalId: id, name };
}

/** A strict validator: any bad entry rejects the WHOLE snapshot (a half-trusted answer must not add or remove anything). */
function validate(raw: unknown): DirectoryGroup[] | null {
  if (raw === null || typeof raw !== "object" || Reflect.get(raw, "ok") !== true) return null;
  const groups: unknown = Reflect.get(raw, "groups");
  if (!Array.isArray(groups) || groups.length > MAX_DIRECTORY_GROUPS) return null;
  const byId = new Map<string, string>();
  for (const g of groups as unknown[]) {
    const entry = parseEntry(g);
    if (entry === null) return null;
    if (!byId.has(entry.externalId)) byId.set(entry.externalId, entry.name);
  }
  return [...byId].map(([externalId, name]) => ({ externalId, name }));
}

const isNotOk = (answer: unknown): boolean => answer !== null && typeof answer === "object" && Reflect.get(answer, "ok") === false;

export class SyncDirectoryGroups {
  constructor(private readonly deps: SyncDirectoryGroupsDeps) {}

  async execute(input: { tenantId: string; userId: string }): Promise<DirectorySyncOutcome> {
    const outcome = await this.run(input);
    this.deps.outcome?.(outcome);
    return outcome;
  }

  private notify(op: "member_add" | "member_remove", count: number): void {
    for (let i = 0; i < count; i++) this.deps.changed?.(op);
  }

  /** The plugin's answer, or "timeout" if it does not answer in time. */
  private async ask(input: { tenantId: string; userId: string }, email: string): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => { resolve("timeout"); }, this.deps.timeoutMs ?? DEFAULT_DIRECTORY_TIMEOUT_MS);
    });
    try {
      return await Promise.race([Promise.resolve().then(() => this.deps.directory.listUserGroups({ tenantId: input.tenantId, userId: input.userId, email })), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async run(input: { tenantId: string; userId: string }): Promise<DirectorySyncOutcome> {
    try {
      const user = await this.deps.userRepository.findById(input.tenantId, input.userId);
      if (user === null || user.status !== "active" || user.tenantId !== input.tenantId) return "skipped_inactive";
      const answer = await this.ask(input, user.email);
      if (answer === "timeout") return "timeout";
      if (isNotOk(answer)) return "unavailable";
      const groups = validate(answer);
      if (groups === null) return "malformed";
      const r = await this.deps.groups.applyDirectorySnapshot({ tenantId: input.tenantId, userId: input.userId, groups, maxGroupsPerMember: resolveMaxGroupsPerMember(this.deps.maxGroupsPerMember) });
      this.notify("member_add", r.added);
      this.notify("member_remove", r.removed);
      return "synced";
    } catch (error) {
      this.deps.warn?.("accounts: directory group sync failed", { error: error instanceof Error ? error.message : String(error) });
      return "error";
    }
  }
}
