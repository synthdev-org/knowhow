// Fixed generic architecture-role vocabulary (plan-conventions-pattern-catalog.md, orchestrator answer 3: an accepted exception to
// "extractors know no repository vocabulary"; agent-assessed 2026-12-19; owner may overrule). Directory names only, no repo's own
// words. Data-only; a change here changes rendered text and needs a rubric re-pin (Phase 7).

/** Layer rank: inner 0, application 1, outer 2. Same rank is never a direction. */
export const LAYER_RANK: Readonly<Record<string, number>> = {
  domain: 0, core: 0, entities: 0, model: 0, models: 0,
  app: 1, application: 1, usecases: 1, "use-cases": 1, interactors: 1, services: 1,
  adapters: 2, infrastructure: 2, infra: 2, persistence: 2, web: 2, http: 2, api: 2, rest: 2, controllers: 2, handlers: 2, routes: 2, presentation: 2, ui: 2,
};
export const INNER_ROLES: readonly string[] = ["domain", "core", "entities", "model", "models"];
export const OUTER_ROLES: readonly string[] = ["adapters", "infrastructure", "infra", "persistence", "web", "http", "api", "rest", "controllers", "handlers", "routes", "presentation", "ui"];
/** MVC-family roles whose file counts the MVC / MVP / MVVM signals read. */
export const MVC_ROLES: readonly string[] = ["models", "views", "controllers", "viewmodels", "presenters"];
/** Every role a package item may name. */
export const ROLE_VOCABULARY: ReadonlySet<string> = new Set([...Object.keys(LAYER_RANK), ...MVC_ROLES, "ports", "entity"]);
/** Vocabulary names that are also framework routing directories (Next.js, Angular, app routers): alone they are not a layer (T7). */
export const FRAMEWORK_ROUTE_ROLES: ReadonlySet<string> = new Set(["app", "pages", "routes", "api"]);
