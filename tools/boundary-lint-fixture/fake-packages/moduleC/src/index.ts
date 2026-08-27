// Fixture violation #2 — deep import: fixture-module-graph.json *does* list
// moduleD as an allowed dependency of moduleC, so the edge itself is legal —
// but reaching past moduleD's barrel straight into its domain/ directory is
// not (architecture rule 14). Must be caught by the generated
// `no-deep-import-tools-boundary-lint-fixture-fake-packages-moduleC` rule.
export { thing } from "../../moduleD/src/domain/thing";
