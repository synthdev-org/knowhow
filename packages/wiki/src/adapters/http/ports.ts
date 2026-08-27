// wiki/adapters/http's OWN narrow, per-consumer interfaces onto the use
// cases/ports it depends on (architecture rule 14 — narrow, purpose-built
// ports; mirrors packages/mcp-server/src/app/ports.ts's `McpServerDeps`
// convention exactly): `Pick<ConcreteClass, "execute">` structural types
// rather than the concrete `GetPage`/`GetStructureTree`/`Search` CLASSES —
// the composition root's real instances satisfy these structurally, and so
// does any fake a unit/integration test constructs (rule-testing rule 4).
//
// Everything wiki/adapters/http touches beyond `WikiContent`'s three
// use cases (`getPage`/`getStructureTree`/`search`): `structureStore` (the
// FULL `StructureStore` port — needed for both the redirect-before-404 check,
// FR6, and the request-edge's `wiki.tenant_config.access_level` lookup,
// edge.ts) and identity/'s `WikiIngressStore` + `IdentityResolver`
// (constructor-injected, never self-constructed — rule 5).
import type { IdentityResolver, WikiIngressStore } from "@knowhow/identity";
import type { LicenseStatusProvider } from "@knowhow/licensing";

import type { Answer } from "../../app/answer.js";
import type { GetPage } from "../../app/get-page.js";
import type { GetStructureTree } from "../../app/get-structure-tree.js";
import type { Search } from "../../app/search.js";
import type { StructureStore } from "../../domain/ports.js";

export type GetPagePort = Pick<GetPage, "execute">;
export type GetStructureTreePort = Pick<GetStructureTree, "execute">;
export type SearchPort = Pick<Search, "execute">;
export type AnswerPort = Pick<Answer, "execute">;

/** Structural — `TokenBucketRateLimiter` satisfies this; so does any fake a test constructs. */
export interface RateLimiter {
  tryConsume(key: string): boolean;
}

export interface WikiServerDeps {
  getPage: GetPagePort;
  getStructureTree: GetStructureTreePort;
  search: SearchPort;
  /** `WikiContent.answer` (docs/plans/plan-complete-wiki.md Phase 3) — the
   * wiki's opt-in "Ask" experience. Required, like every other WikiContent
   * use case above; `answerSynthesisEnabled` below is the boot-time gate on
   * whether its routes are actually reachable, not this field's presence. */
  answer: AnswerPort;
  structureStore: StructureStore;
  wikiIngressStore: WikiIngressStore;
  identityResolver: IdentityResolver;
  /** Checked immediately after tenant resolution, before any `WikiContent`
   * call (spec-wiki.md "Licensing"; license-gate.ts). Required, not
   * optional — unlike `rateLimiter` there is no safe no-op default for a
   * licensing check. */
  licenseStatusProvider: LicenseStatusProvider;
  /** Defaults to a real `TokenBucketRateLimiter` (rate-limiter.ts) when omitted — never a no-op (plan-phase-6.md: "must be REAL, not a no-op stub"). */
  rateLimiter?: RateLimiter;
  /** `/wiki/api/answer`'s OWN dedicated bucket (Phase 3) — defaults to a
   * real `TokenBucketRateLimiter` (rate-limiter.ts's `DEFAULT_ANSWER_*`
   * constants) when omitted, same "never a no-op" convention as
   * `rateLimiter` above. Kept as a SEPARATE instance/field (never shared
   * with `rateLimiter`) so exhausting one bucket never affects the other
   * (`rateLimiterFor`, wiki-http-server.ts). */
  answerRateLimiter?: RateLimiter;
  /** `WIKI_ANSWER_SYNTHESIS_ENABLED` — boot-time kill switch (Phase 3;
   * "Compatibility & rollout": default `false` until manually verified in a
   * real environment). Disabled means `POST /wiki/api/answer` and
   * `GET /wiki/ask` both answer 404, indistinguishable from a route that
   * doesn't exist — same convention as `accounts/`'s own
   * `publicSignupEnabled` kill switch. Required, not optional — a boot-time
   * gate must always be an explicit choice at the composition root, never a
   * silently-defaulted one. */
  answerSynthesisEnabled: boolean;
}
