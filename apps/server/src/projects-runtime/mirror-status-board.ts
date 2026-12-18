// What the last mirror fetch of each GitHub source did, kept in this process for the status the admin sees (Phase 7C: "a
// failed fetch ... shows on the source's status with the age of that copy"). In memory only: it is derived state, rebuilt by
// the next sync, and holds ids, timestamps and a bounded reason; never a token or a git message.

import type { MirrorFailureReason } from "@knowhow/connectors-code";

import type { MirrorStatus } from "./project-source-statuses.js";

/** Plain words for the admin; also what a failed sync shows. */
export function mirrorReasonText(reason: MirrorFailureReason): string {
  switch (reason) {
    case "auth":
      return "GitHub refused access: the connection, installation or token is no longer valid";
    case "not_found":
      return "GitHub could not find the repository or branch";
    case "timeout":
      return "fetching from GitHub took too long";
    case "too_large":
      return "the repository is larger than the size limit";
    case "quota":
      return "this workspace's repository storage limit is full";
    case "invalid":
      return "the repository settings are not valid";
    default:
      return "GitHub could not be reached";
  }
}

export class MirrorStatusBoard {
  private readonly bySource = new Map<string, MirrorStatus>();

  ok(sourceId: string, fetchedAt: string): void {
    this.bySource.set(sourceId, { fetchedAt, stale: false });
  }

  /** The last good copy is being served (`fetchedAt` is its age). */
  stale(sourceId: string, fetchedAt: string, reason: MirrorFailureReason): void {
    this.bySource.set(sourceId, { fetchedAt, stale: true, reason: mirrorReasonText(reason) });
  }

  /** No copy exists. Keeps the previous `fetchedAt` if one was known. */
  failed(sourceId: string, reason: MirrorFailureReason | "revoked"): void {
    const previous = this.bySource.get(sourceId);
    this.bySource.set(sourceId, {
      ...(previous?.fetchedAt ? { fetchedAt: previous.fetchedAt } : {}),
      stale: true,
      reason: reason === "revoked" ? "the GitHub connection was removed or uninstalled" : mirrorReasonText(reason),
    });
  }

  get = (sourceId: string): MirrorStatus | undefined => this.bySource.get(sourceId);

  forget(sourceId: string): void {
    this.bySource.delete(sourceId);
  }
}
