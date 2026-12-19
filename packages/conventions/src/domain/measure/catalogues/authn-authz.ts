// Authentication and authorization libraries (entry 38). Data only; see `library-entry.ts`. Only `authz` entries feed the
// permission-check items: passport, jsonwebtoken, bcrypt and the like authenticate, they do not decide who may do what.
import type { LibraryEntry } from "./library-entry.js";

export const AUTHN_AUTHZ_LABEL = "an authentication or authorization library";
export const AUTHN_AUTHZ: readonly LibraryEntry[] = [
  { name: "passport", family: "js", specs: ["passport"] },
  { name: "jsonwebtoken", family: "js", specs: ["jsonwebtoken"] },
  { name: "jose", family: "js", specs: ["jose"] },
  { name: "@casl/ability", family: "js", specs: ["@casl/ability"], authz: true },
  { name: "casbin", family: "js", specs: ["casbin"], authz: true },
  { name: "argon2", family: "js", specs: ["argon2"] },
  { name: "bcrypt", family: "js", specs: ["bcrypt", "bcryptjs"] },
  { name: "openid-client", family: "js", specs: ["openid-client"] },
  { name: "express-session", family: "js", specs: ["express-session"] },
  { name: "github.com/casbin/casbin", family: "go", specs: ["github.com/casbin/casbin"], authz: true },
];

/** Call names that make a file a permission-check site (entry 38). */
export const PERMISSION_CALL = /\b(?:can|cannot|authorize|requirePermission|requireRole|hasRole|hasPermission)\s*\(/;
