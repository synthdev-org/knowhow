// Display name stored on an agent key (spec-agent-notes.md D14): 1-100 chars,
// NFC, single line (the notes `title` grammar), so nothing that can forge a
// header line ever reaches a note.

import { ValidationError } from "./errors.js";

const FORBIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const MAX_CODE_POINTS = 100;

export function validateAgentKeyDisplayName(raw: string): string {
  const name = raw.normalize("NFC");
  if (!/\S/.test(name)) {
    throw new ValidationError("displayName", "must not be blank");
  }
  if ([...name].length > MAX_CODE_POINTS) {
    throw new ValidationError("displayName", `must be at most ${MAX_CODE_POINTS} characters`);
  }
  if (FORBIDDEN.test(name)) {
    throw new ValidationError("displayName", "must be a single line without control characters");
  }
  return name;
}

/** The member's name for the snapshot: accounts stores only an email, so the local part stands in. */
export function defaultAgentKeyDisplayName(email: string): string {
  return [...(email.split("@")[0] ?? email)].slice(0, MAX_CODE_POINTS).join("");
}
