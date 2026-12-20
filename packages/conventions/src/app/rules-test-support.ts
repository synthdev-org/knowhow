// TEST-ONLY: a published profile with rules, wired with the in-memory fakes. Not exported from the barrel.
import { profileSourceId } from "../domain/profile-identity.js";
import { unit } from "../domain/rules/rule-fixtures.js";
import type { ConventionRuleRecord, RuleStatus, RuleUnit } from "../domain/dtos.js";
import { EMPTY_EVIDENCE, FakeIngest, FakeReader, InMemoryRuleStore, InMemoryRunStore, RecordingLog } from "../testing/in-memory.js";
import { ConventionRuleAdminService } from "./convention-rule-admin.js";
import { PublishProfile } from "./publish-profile.js";
import { RepublishWithRules } from "./republish-with-rules.js";
import { SyncRules } from "./sync-rules.js";

export const T = "tenant-a";
export const REPO = "acme/app";
export const BRANCH = "main";
export const ID = profileSourceId(REPO, BRANCH);
export const scope = { tenantId: T, repo: REPO, branch: BRANCH, excludePathRegexes: [] as string[] };
export const NOW = new Date("2026-12-20T00:00:00Z");

export const RULE_A = "Never import the adapters package from the domain package.";
export const RULE_B = "Always run the full test suite before opening a pull request.";

export function rulesWorld(opts: { tenantIds?: string[]; sensitivity?: "public" | "internal" | "restricted" | "confidential" } = {}) {
  const ingest = new FakeIngest();
  const reader = new FakeReader();
  reader.set(REPO, BRANCH, opts.sensitivity ?? "internal");
  const runs = new InMemoryRunStore();
  const rules = new InMemoryRuleStore();
  const log = new RecordingLog();
  const now = () => NOW;
  const publish = new PublishProfile({ ingest, reader, store: runs, log, now, rules: { store: rules } });
  const syncRules = new SyncRules({ rules, runs, log, now });
  const republish = new RepublishWithRules({ ingest, reader, runs, rules, log, now });
  const admin = new ConventionRuleAdminService({ rules, republish, tenantIds: opts.tenantIds ?? [T], log, now });
  const content = (): string => ingest.get(T, "conventions", ID)!.content;
  const harvest = async (candidates: RuleUnit[], complete = true, paths: { skippedPathKeys?: string[]; unfinishedPaths?: string[] } = {}) => {
    await syncRules.execute({ tenantId: T, profileId: ID, candidates, complete, ...paths, sourceHashes: {}, epoch: (await runs.get(T, ID))?.epoch ?? 0 });
  };
  const publishNow = () => publish.execute({ tenantId: T, scope, evidence: EMPTY_EVIDENCE });
  const decide = (ruleId: string, decision: "approve" | "reject" | "suspend" | "reinstate" | "reopen", expectedStatus: RuleStatus) =>
    admin.decide({ tenantId: T, userId: "admin-1", profileId: ID, ruleId, decision, expectedStatus });
  return { ingest, reader, runs, rules, log, publish, syncRules, republish, admin, content, harvest, publishNow, decide };
}

export const candidate = (text: string, over: Partial<RuleUnit> = {}): RuleUnit => unit({ text, path: "docs/rules/architecture.md", ...over });
export type { ConventionRuleRecord };
