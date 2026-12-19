// Fixed vocabulary for error-types.ts (entry 28). Data only; agent-assessed 2026-12-19; owner may overrule. A change here changes
// which files count as database callers, so it needs a rubric re-pin (Phase 7).

/** Module specifiers (exact, or as a `<name>/...` subpath) whose import makes `.query(` in the same file a database call. */
export const DATABASE_LIBRARIES: readonly string[] = [
  "pg", "pg-promise", "postgres", "mysql", "mysql2", "mariadb", "mssql", "oracledb", "better-sqlite3", "sqlite3", "sqlite",
  "mongodb", "mongoose", "redis", "ioredis", "knex", "kysely", "slonik", "sequelize", "typeorm", "drizzle-orm", "@prisma/client", "@neondatabase/serverless",
];

/** Error constructors the language runtime declares. */
export const BUILTIN_ERRORS: ReadonlySet<string> = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError", "AggregateError"]);
