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
  now?: () => number;
}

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
    } catch {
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
    done(outcome.status);
    return outcome;
  }
}
