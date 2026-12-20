// The two writes every publication path shares (PublishProfile re-publish, ReconcileProfiles re-stamp and
// unpublish). Re-publish always goes through `indexDocument`, never `reindexDocument`, which would reuse the stored
// context defaults and silently ignore a sensitivity change (PRD R15, plan A10).
import { sensitivityRank, type ContextDefaults, type DocumentIngest, type IndexDocumentInput } from "@knowhow/indexing";

import { fingerprint, PROFILE_SOURCE, profileSourceId } from "../domain/profile-identity.js";
import type { ConventionRunRecord, ConventionRunStore } from "../domain/ports.js";

/** Profile documents are trust tier 3: derived, unreviewed text must not outrank reviewed sources (D14). */
const PROFILE_TRUST_TIER = 3;

export interface ProfileIoDeps {
  ingest: Pick<DocumentIngest, "indexDocument" | "deleteDocument">;
  store: ConventionRunStore;
}

export interface ProfileWrite {
  input: IndexDocumentInput;
  contentFingerprint: string;
  sensitivityFingerprint: string;
  publishedAt: string;
  sensitivity: ContextDefaults["sensitivity"];
}

export function buildProfileWrite(args: {
  tenantId: string;
  repo: string;
  branch: string;
  title: string;
  content: string;
  container: ContextDefaults;
  prior: ConventionRunRecord | null;
  now: Date;
}): ProfileWrite {
  const { container, prior } = args;
  const contentFingerprint = fingerprint(args.title, args.content);
  // The container's scopes are copied for ranking only; sensitivity is the access control (R12, R29).
  const stamp: ContextDefaults = { scopes: [...container.scopes], trustTier: PROFILE_TRUST_TIER, sensitivity: container.sensitivity };
  const sensitivityFingerprint = fingerprint(stamp.sensitivity, JSON.stringify([...stamp.scopes].sort()), String(stamp.trustTier));
  // assertedAt feeds indexing's dedup fingerprint, so it only moves when the document or its stamp does.
  const unchanged = prior?.contentFingerprint === contentFingerprint && prior.sensitivityFingerprint === sensitivityFingerprint && prior.publishedAt !== null;
  const publishedAt = unchanged ? prior.publishedAt! : args.now.toISOString();
  return {
    contentFingerprint,
    sensitivityFingerprint,
    publishedAt,
    sensitivity: stamp.sensitivity,
    input: {
      tenantId: args.tenantId,
      source: PROFILE_SOURCE,
      sourceID: profileSourceId(args.repo, args.branch),
      sourceUrl: null,
      title: args.title,
      content: args.content,
      format: "markdown",
      assertedAt: publishedAt,
      metadata: { repo: args.repo, branch: args.branch, derived: true },
      contextDefaults: stamp,
      // No containerKey (D14): no container policy row ties a profile to a code container's policy.
    },
  };
}

export async function recordPublished(deps: ProfileIoDeps, w: ProfileWrite, args: { tenantId: string; repo: string; branch: string; title: string; content: string; now: Date; outcome: string; baseContent?: string | null }): Promise<void> {
  await deps.store.upsert(args.tenantId, {
    profileId: w.input.sourceID,
    repo: args.repo,
    branch: args.branch,
    status: "published",
    contentFingerprint: w.contentFingerprint,
    sensitivity: w.sensitivity,
    sensitivityFingerprint: w.sensitivityFingerprint,
    title: args.title,
    content: args.content,
    // The document without the rules section, and the republish marker cleared. `null` = rules are off, so no base is kept: a stale base must never be
    // restored later. Absent = columns untouched (a re-stamp that keeps the stored base).
    ...(args.baseContent === undefined ? {} : { baseContent: args.baseContent, rulesDirty: false }),
    publishedAt: w.publishedAt,
    missingCycles: 0,
    emptyListingCycles: 0,
    finishedAt: args.now.toISOString(),
    lastCheckedAt: args.now.toISOString(),
    outcome: args.outcome,
  });
}

/** Fail-closed removal: delete the document (idempotent), then record that nothing is published. Throws if the delete does. */
export async function unpublish(deps: ProfileIoDeps, args: { tenantId: string; repo: string; branch: string; outcome: string; now: Date; status?: "unpublished" | "removed" | "purged" }): Promise<void> {
  const profileId = profileSourceId(args.repo, args.branch);
  await deps.ingest.deleteDocument(args.tenantId, PROFILE_SOURCE, profileId);
  await deps.store.upsert(args.tenantId, {
    profileId,
    repo: args.repo,
    branch: args.branch,
    status: args.status ?? "unpublished",
    contentFingerprint: null,
    sensitivity: null,
    sensitivityFingerprint: null,
    title: null,
    content: null,
    publishedAt: null,
    missingCycles: 0,
    emptyListingCycles: 0,
    finishedAt: args.now.toISOString(),
    lastCheckedAt: args.now.toISOString(),
    outcome: args.outcome,
  });
}

/**
 * Call BEFORE an `indexDocument` that loosens the stamp. A crash between that write and `recordPublished` would leave the
 * document at the looser level while the row still claims the stricter one, and a later reconcile (which trusts the row)
 * would then never re-stamp if the container tightened again. Recording the looser level first keeps the row's claim
 * never stricter than the document's real stamp; if the write then does not happen, the row is merely conservative-wrong
 * in the safe direction (the document is stricter than needed).
 */
export async function recordPendingLooserStamp(deps: ProfileIoDeps, args: { tenantId: string; repo: string; branch: string; prior: ConventionRunRecord | null; next: ContextDefaults["sensitivity"] }): Promise<void> {
  const { prior } = args;
  if (prior?.sensitivity == null || sensitivityRank(args.next) >= sensitivityRank(prior.sensitivity)) return;
  await deps.store.upsert(args.tenantId, { profileId: profileSourceId(args.repo, args.branch), repo: args.repo, branch: args.branch, sensitivity: args.next });
}
