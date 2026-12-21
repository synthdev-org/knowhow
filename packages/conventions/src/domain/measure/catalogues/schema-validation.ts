// Schema-validation libraries (entry 34). Data only; see `library-entry.ts`.
import type { LibraryEntry } from "./library-entry.js";

export const SCHEMA_VALIDATION_LABEL = "a schema-validation library";
export const SCHEMA_VALIDATION: readonly LibraryEntry[] = [
  { name: "zod", family: "js", specs: ["zod"] },
  { name: "joi", family: "js", specs: ["joi", "@hapi/joi"] },
  { name: "yup", family: "js", specs: ["yup"] },
  { name: "ajv", family: "js", specs: ["ajv"] },
  { name: "valibot", family: "js", specs: ["valibot"] },
  { name: "io-ts", family: "js", specs: ["io-ts"] },
  { name: "@sinclair/typebox", family: "js", specs: ["@sinclair/typebox"] },
  { name: "class-validator", family: "js", specs: ["class-validator"] },
  { name: "pydantic", family: "py", specs: ["pydantic"] },
  { name: "jsonschema", family: "py", specs: ["jsonschema"] },
];
