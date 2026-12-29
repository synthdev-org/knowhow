// Reflect use case (plan-memory-reflect.md Phase 2): the policy gate in front of `SynthesizeAnswer`'s reflect mode.
// Consent, per-member rate limit and tenant budget are checked BEFORE retrieval and before any model call, in that order, so a
// refused call costs nothing. The decision never depends on anyone else's data (no existence oracle, RF-D2). The member id is the
// server-injected identity, never a caller argument; the viewer rides `queryContext` exactly as for search.
import type { QueryContext } from "../domain/query-context.js";
import type { AnswerOutcome, SearchOpts } from "./dtos.js";
import type { SynthesizeAnswer } from "./synthesize-answer.js";

export type ReflectDenyReason = "reflect_disabled" | "rate_limited" | "budget_exhausted";
export type ReflectDecision = { allow: true } | { allow: false; reason: ReflectDenyReason };

/** What `Reflect` needs from the composition root: consent (tenant setting), per-member rate limit and the tenant budget. */
export interface ReflectPolicyPort {
  check(tenantId: string, memberId: string): Promise<ReflectDecision>;
}

export type ReflectOutcome = AnswerOutcome | { status: "denied"; reason: ReflectDenyReason };

export interface ReflectDeps {
  policy: ReflectPolicyPort;
  /** The SAME use case type as the wiki's, a separate instance (own `onOutcome`); reached only through the reflect options. */
  synthesizeAnswer: Pick<SynthesizeAnswer, "execute">;
  /** Counter hook: closed enum outcomes (`memory_reflect_calls_total`). */
  onCall?(outcome: ReflectCallOutcome, durationSeconds: number): void;
  /** Histogram hook: how many sources the model saw (cited count). */
  onSources?(count: number): void;
  /** Counter hook (`memory_reflect_abstained_total{reason}`): closed set, so a model outage reads apart from a content gap. */
  onAbstain?(reason: ReflectAbstainReason): void;
  /** Warning hook: closed event name and fields without any content, query, id or error text. */
  onWarn?(event: "memory.reflect_policy_failed", fields: { tenantId: string; error_class: string }): void;
  now?: () => number;
}

export type ReflectAbstainReason = "restricted_sources" | "insufficient_sources" | "synthesis_unavailable";

export type ReflectCallOutcome = "answered" | "abstained" | "no_results" | "rate_limited" | "budget_exhausted" | "disabled" | "error";

export class Reflect {
  constructor(private readonly deps: ReflectDeps) {}

  /** Throws only when retrieval itself fails (counted `error`, rethrown). */
  async execute(query: string, scope: "memory" | "all", memberId: string, queryContext: QueryContext, opts: SearchOpts = {}): Promise<ReflectOutcome> {
    const now = this.deps.now ?? Date.now;
    const t0 = now();
    const done = (outcome: ReflectCallOutcome): void => { this.deps.onCall?.(outcome, (now() - t0) / 1000); };
    let decision: ReflectDecision;
    try {
      decision = await this.deps.policy.check(queryContext.tenantId, memberId);
    } catch (error) {
      try {
        this.deps.onWarn?.("memory.reflect_policy_failed", { tenantId: queryContext.tenantId, error_class: error instanceof Error ? error.constructor.name : typeof error });
      } catch {
        // telemetry is best-effort
      }
      done("error");
      return { status: "abstained", reason: "synthesis_unavailable" }; // a policy read failure fails closed, no model call
    }
    if (!decision.allow) {
      done(decision.reason === "reflect_disabled" ? "disabled" : decision.reason);
      return { status: "denied", reason: decision.reason };
    }
    let outcome: AnswerOutcome;
    try {
      outcome = await this.deps.synthesizeAnswer.execute(query, queryContext, opts, { purpose: "reflect", memoryEligible: true, scope });
    } catch (error) {
      done("error");
      throw error;
    }
    if (outcome.status === "answered") this.deps.onSources?.(outcome.citations.length);
    if (outcome.status === "abstained") this.deps.onAbstain?.(toAbstainReason(outcome.reason));
    done(outcome.status);
    return outcome;
  }
}

/** The model's own editorial abstain (free text) is a content gap: anything outside the other two closed reasons maps to `insufficient_sources`. */
function toAbstainReason(reason: string): ReflectAbstainReason {
  return reason === "restricted_sources" || reason === "synthesis_unavailable" ? reason : "insufficient_sources";
}
