// The ONE place the module's plaintext-password floor lives (a domain
// invariant — "what counts as an acceptable password" — so it sits in
// domain/, architecture rule 2/"Directory shape"). Every use case that
// accepts a caller-chosen plaintext password (RegisterAccount,
// AcceptInvitation, ResetPassword) enforces it through this function; none
// may hash a password it hasn't passed through here first. Previously the
// check lived only in RegisterAccount, which let invited users and
// password-resetters set an empty/1-char password that Login then happily
// verified.
//
// spec-accounts.md states no password policy (it fixes the HASHING algorithm
// — argon2id — but is silent on plaintext requirements), so the floor of 8
// is a conservative choice, not a spec value.

import { ValidationError } from "./errors.js";

export const MIN_PASSWORD_LENGTH = 8;

/**
 * Throws {@link ValidationError} (carrying `field` so a transport layer can
 * map it to a form error) unless `password` meets the module-wide policy:
 * non-blank and at least {@link MIN_PASSWORD_LENGTH} characters. Whitespace
 * is not trimmed away from a password's LENGTH — only an all-whitespace
 * password is treated as empty.
 */
export function assertAcceptablePassword(field: string, password: string): void {
  if (password.trim() === "" || password.length < MIN_PASSWORD_LENGTH) {
    throw new ValidationError(field, `must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
}
