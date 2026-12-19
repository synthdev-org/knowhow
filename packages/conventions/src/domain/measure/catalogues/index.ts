// Every fixed catalogue vocabulary the measure modules and pattern signals read, as one plain-data record: the single source the Phase 7
// evaluation appendix prints (plan-conventions-pattern-catalog.md Phase 7), so the judge sees exactly the words the code matches.
// Adding a catalogue file without listing it here fails `tools/conventions-catalog-eval.test.ts` (it compares against the directory).
import { API_DEFINITION_FILES, API_STYLE_LIBRARIES, API_STYLES } from "./api-style.js";
import { AUTHN_AUTHZ, AUTHN_AUTHZ_LABEL, PERMISSION_CALL } from "./authn-authz.js";
import { DI_CONTAINER, DI_CONTAINER_LABEL } from "./di-container.js";
import { BUILTIN_ERRORS, DATABASE_LIBRARIES } from "./error-types.js";
import { LOGGING, LOGGING_LABEL } from "./logging.js";
import { METRICS, METRICS_LABEL } from "./metrics.js";
import { INNER_ROLES, LAYER_RANK, MVC_ROLES, OUTER_ROLES, ROLE_VOCABULARY } from "./roles.js";
import { SCHEMA_VALIDATION, SCHEMA_VALIDATION_LABEL } from "./schema-validation.js";
import { TEST_FRAMEWORKS } from "./test-frameworks.js";

/** `catalogue file name (without .ts)` -> its data, JSON-friendly (sets as sorted arrays, regexes as source strings). */
export const CATALOGUE_VOCABULARIES: Readonly<Record<string, unknown>> = {
  "api-style": { styles: API_STYLES, libraries: API_STYLE_LIBRARIES, definitionFiles: Object.fromEntries(Object.entries(API_DEFINITION_FILES).map(([k, v]) => [k, v ? String(v) : null])) },
  "authn-authz": { label: AUTHN_AUTHZ_LABEL, libraries: AUTHN_AUTHZ, permissionCall: String(PERMISSION_CALL) },
  "di-container": { label: DI_CONTAINER_LABEL, libraries: DI_CONTAINER },
  "error-types": { databaseLibraries: DATABASE_LIBRARIES, builtinErrors: [...BUILTIN_ERRORS].sort() },
  logging: { label: LOGGING_LABEL, libraries: LOGGING },
  metrics: { label: METRICS_LABEL, libraries: METRICS },
  roles: { layerRank: LAYER_RANK, innerRoles: INNER_ROLES, outerRoles: OUTER_ROLES, mvcRoles: MVC_ROLES, roleVocabulary: [...ROLE_VOCABULARY].sort() },
  "schema-validation": { label: SCHEMA_VALIDATION_LABEL, libraries: SCHEMA_VALIDATION },
  "test-frameworks": { frameworks: TEST_FRAMEWORKS },
};
