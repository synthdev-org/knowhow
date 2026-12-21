// docs/plans/plan-conventions-sourced-rules.md R20's management-plane routes (all under /api/accounts), thin like project-handlers.ts:
//   GET  /convention-rules                 cursor-paginated, filters profileId and status
//   POST /convention-rules/{ruleId}/decision   { profileId, decision, expectedStatus }  (409 on a stale expectedStatus; the same decision twice is 200)
//   POST /convention-rules/bulk-approve        { profileId, sourceClass }                (config classes only)
// The whole group is absent (404) unless the composition root wires it, which it does only when CONVENTIONS_RULES_ENABLED is on. Every CASL check lives in
// accounts/app/convention-rules.ts; tenantId/userId/role come ONLY from the session. Errors never carry rule text, a path or a quote: the field name or a status.
// CSRF/CORS posture is the siblings' (session cookie SameSite=Lax, JSON bodies only, same-origin reverse proxy: plan-management-plane.md 3.5), unchanged.
import type { IncomingMessage, ServerResponse } from "node:http";

import { injectionLike, type ConventionRuleRecord } from "@knowhow/conventions";

import type { BulkApproveAccountConventionRules, DecideAccountConventionRule, ListAccountConventionRules } from "../../app/convention-rules.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { ForbiddenError, ValidationError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  conventionRuleBulkApproveRequestSchema,
  conventionRuleDecisionRequestSchema,
  listConventionRulesQuerySchema,
  type BulkApproveConventionRulesResponse,
  type ConventionRuleConflictResponse,
  type ConventionRuleDto,
  type DecideConventionRuleResponse,
  type ErrorResponse,
  type ListConventionRulesResponse,
} from "./contract.js";

export interface ConventionRuleHandlerDeps {
  listAccountConventionRules: Pick<ListAccountConventionRules, "execute">;
  decideAccountConventionRule: Pick<DecideAccountConventionRule, "execute">;
  bulkApproveAccountConventionRules: Pick<BulkApproveAccountConventionRules, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}
export interface ConventionRuleRouteContext {
  deps: ConventionRuleHandlerDeps;
}

export function toRuleDto(r: ConventionRuleRecord): ConventionRuleDto {
  return {
    ruleId: r.ruleId, profileId: r.profileId, text: r.text, path: r.path, startLine: r.startLine, endLine: r.endLine, sourceClass: r.sourceClass, unitKind: r.unitKind,
    modal: r.modal, enforcement: r.enforcement, gateLinks: r.gateLinks.map((g) => ({ path: g.path, line: g.line })),
    evidence: r.evidence.map((e) => ({ kind: e.kind, label: e.label, numerator: e.numerator, denominator: e.denominator, examples: [...e.examples] })),
    alsoIn: r.alsoIn.map((a) => ({ path: a.path, startLine: a.startLine })), injectionLike: injectionLike(r.text), status: r.status, firstSeenAt: r.firstSeenAt, lastVerifiedAt: r.lastVerifiedAt,
    decidedBy: r.decidedBy, decidedAt: r.decidedAt,
  };
}

function respondForError(res: ServerResponse, route: string, error: unknown): void {
  if (error instanceof ValidationError) sendJson(res, 400, { error: "validation_failed", field: error.field } satisfies ErrorResponse);
  else if (error instanceof ForbiddenError) sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
  else {
    // eslint-disable-next-line no-console
    console.error(`accounts: ${route} failed - use case rejected`, error instanceof Error ? error.name : "error");
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
  }
}

async function requireSession(req: IncomingMessage, res: ServerResponse, ctx: ConventionRuleRouteContext, route: string): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    respondForError(res, route, error);
    return undefined;
  }
}

async function readBody<T>(req: IncomingMessage, res: ServerResponse, parse: (raw: unknown) => { success: true; data: T } | { success: false; error: { issues: readonly { path: readonly PropertyKey[] }[] } }): Promise<T | undefined> {
  // Defence in depth on the approval routes (review 2026-12-20): a body that is not declared JSON is refused before it is read, so a cross-site form or a
  // "simple" fetch (text/plain, no CORS preflight) can never carry an approval, whatever the cookie's SameSite does.
  if (!/^application\/json\s*(?:;|$)/i.test(String(req.headers["content-type"] ?? ""))) {
    sendJson(res, 415, { error: "unsupported_media_type" } satisfies ErrorResponse);
    return undefined;
  }
  let raw: unknown;
  try {
    raw = await readBoundedJsonBody(req);
  } catch (error) {
    sendJson(res, error instanceof PayloadTooLargeError ? 413 : 400, { error: error instanceof PayloadTooLargeError ? "payload_too_large" : "invalid_argument" } satisfies ErrorResponse);
    return undefined;
  }
  const parsed = parse(raw);
  if (!parsed.success) {
    sendJson(res, 400, { error: "validation_failed", field: String(parsed.error.issues[0]?.path[0] ?? "body") } satisfies ErrorResponse);
    return undefined;
  }
  return parsed.data;
}

const acting = (s: AuthenticatedSession) => ({ actingRole: s.role, actingUserId: s.userId, tenantId: s.tenantId });

export async function handleListConventionRules(req: IncomingMessage, res: ServerResponse, ctx: ConventionRuleRouteContext, url: URL): Promise<void> {
  const session = await requireSession(req, res, ctx, "convention-rules");
  if (session === undefined) return;
  const parsed = listConventionRulesQuerySchema.safeParse(Object.fromEntries(url.searchParams));
  if (!parsed.success) {
    sendJson(res, 400, { error: "validation_failed", field: String(parsed.error.issues[0]?.path[0] ?? "query") } satisfies ErrorResponse);
    return;
  }
  try {
    const page = await ctx.deps.listAccountConventionRules.execute({ actingRole: session.role, tenantId: session.tenantId, ...parsed.data });
    sendJson(res, 200, { rules: page.rules.map(toRuleDto), nextCursor: page.nextCursor } satisfies ListConventionRulesResponse);
  } catch (error) {
    respondForError(res, "convention-rules", error);
  }
}

export async function handleDecideConventionRule(req: IncomingMessage, res: ServerResponse, ctx: ConventionRuleRouteContext, ruleId: string): Promise<void> {
  const session = await requireSession(req, res, ctx, "convention-rule-decision");
  if (session === undefined) return;
  const body = await readBody(req, res, (raw) => conventionRuleDecisionRequestSchema.safeParse(raw));
  if (body === undefined) return;
  try {
    const result = await ctx.deps.decideAccountConventionRule.execute({ ...acting(session), ruleId, ...body });
    switch (result.kind) {
      case "ok":
        sendJson(res, 200, { rule: toRuleDto(result.rule), changed: result.changed, republish: result.republish } satisfies DecideConventionRuleResponse);
        return;
      case "not_found":
        sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse);
        return;
      case "conflict":
        sendJson(res, 409, { error: "conflict", currentStatus: result.current } satisfies ConventionRuleConflictResponse);
        return;
      case "refused":
        sendJson(res, 409, { error: "transition_not_allowed", currentStatus: result.current } satisfies ConventionRuleConflictResponse);
        return;
      case "not_allowlisted":
        sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
        return;
    }
  } catch (error) {
    respondForError(res, "convention-rule-decision", error);
  }
}

export async function handleBulkApproveConventionRules(req: IncomingMessage, res: ServerResponse, ctx: ConventionRuleRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "convention-rules-bulk");
  if (session === undefined) return;
  const body = await readBody(req, res, (raw) => conventionRuleBulkApproveRequestSchema.safeParse(raw));
  if (body === undefined) return;
  try {
    const result = await ctx.deps.bulkApproveAccountConventionRules.execute({ ...acting(session), ...body });
    if (result.kind === "ok") sendJson(res, 200, { approved: result.approved } satisfies BulkApproveConventionRulesResponse);
    else if (result.kind === "prose_class_refused") sendJson(res, 400, { error: "validation_failed", field: "sourceClass" } satisfies ErrorResponse);
    else sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
  } catch (error) {
    respondForError(res, "convention-rules-bulk", error);
  }
}
