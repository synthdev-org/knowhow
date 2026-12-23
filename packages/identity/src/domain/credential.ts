// Freeze-#1 contract (docs/plans/plan-phase-1.md "6. identity/").

import type { AccessLevel } from "./principal.js";

/**
 * Opaque, transport-normalized. A tagged DTO, NOT a raw HTTP request or live
 * session (architecture rule 10, spec-identity.md principle 2). The
 * transport does the raw-request -> `Credential` normalization at its own
 * edge; the resolver it is wired with interprets only its own variant.
 *
 * The `oauth` variant (spec-oidc-machine-credentials.md, Phase 1) backs
 * `mcp-server/`'s machine-credential path — resolved by `OAuthResolver`,
 * routed to by `DispatchingIdentityResolver` (Phase 2) via a JWT-shape
 * heuristic at the transport edge, never by this module.
 *
 * The `wiki_request` variant is declared now even though its resolver
 * (`WikiRequestResolver`) is explicitly Phase 6 work (spec-identity.md (b);
 * plan-phase-1.md "6. identity/") — so the frozen union never has to widen
 * later when that resolver lands (docs/plans/plan-seams.md seam H).
 */
export type Credential =
  | { kind: "api_key"; token: string }
  | {
      kind: "wiki_request";
      ingressKey: string;
      sharedSecret?: string;
      /**
       * Supplied by `wiki/adapters/http` from `wiki.tenant_config.access_level`
       * (wiki/'s own data) — `identity/` never reads that table directly
       * (architecture rule 11, one data owner per table). The resolver only
       * stamps this value onto the resolved `Principal`; it does not look it
       * up itself. See spec-identity.md "(b) Wiki request-resolution adapter".
       */
      fixedAccessLevel: AccessLevel;
    }
  | {
      kind: "webhook_token";
      /**
       * The URL path segment itself (`POST /webhooks/incoming/{webhookToken}`)
       * — the lowest common denominator every candidate automation tool
       * supports, including plain "Webhooks by Zapier," which can't set
       * custom headers or compute a signature
       * (spec-webhook-connector.md "Auth" — decision 1). `connectors/webhook/
       * adapters/http` normalizes the raw path segment into this variant at
       * its own transport edge; `WebhookTokenResolver` only ever reads
       * `token` off it.
       */
      token: string;
    }
  | {
      kind: "oauth";
      /**
       * The raw bearer JWT presented by the machine client. No further
       * fields — everything else needed to resolve it (issuer, client
       * registration, tenant) is looked up server-side via the registered
       * `(issuer, client_id)` pair (spec-oidc-machine-credentials.md
       * Decision 5), never carried on the credential itself, same "opaque
       * bearer" shape `api_key`/`webhook_token` already use.
       */
      token: string;
    }
  | {
      kind: "agent_note_key";
      /**
       * The raw `knk_...` bearer token presented to the agent-notes endpoint
       * (spec-agent-notes.md R6). Only `AgentKeyResolver` interprets it; a
       * different kind never resolves here and this kind never resolves on
       * any other resolver.
       */
      token: string;
    };
