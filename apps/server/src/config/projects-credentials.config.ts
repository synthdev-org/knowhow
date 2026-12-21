// The sealing keys shared by every projects credential feature (pasted GitHub tokens, Phase 8's Confluence/Slack/GitHub
// tokens): PROJECTS_CREDENTIAL_ENCRYPTION_KEY / PROJECTS_CREDENTIAL_PREVIOUS_KEYS, one protector for all of them. Each
// feature's own config file imports this loader, so no config file reads a sibling's namespace (architecture rule 13).
// Also what the rewrap tool needs: it has no mirror volume or public URL.

export const CREDENTIAL_KEY_BYTES = 32;

function fail(name: string, message: string): never {
  throw new Error(`${name}: ${message}`);
}

function decodeKey(name: string, raw: string): Buffer {
  const decoded = Buffer.from(raw.trim(), "base64");
  if (decoded.length !== CREDENTIAL_KEY_BYTES) fail(name, `must decode (standard base64) to exactly ${CREDENTIAL_KEY_BYTES} bytes — generate one with \`openssl rand -base64 32\``);
  return decoded;
}

/** `flag` names the feature flag that needs the key, for the error message. Never echoes a key value. */
export function loadCredentialKeys(env: NodeJS.ProcessEnv, flag: string): { credentialKey: Buffer; previousKeys: Buffer[] } {
  const rawKey = env.PROJECTS_CREDENTIAL_ENCRYPTION_KEY;
  if (rawKey === undefined || rawKey.trim() === "") fail("PROJECTS_CREDENTIAL_ENCRYPTION_KEY", `is required when ${flag}=true — generate one with \`openssl rand -base64 32\``);
  const credentialKey = decodeKey("PROJECTS_CREDENTIAL_ENCRYPTION_KEY", rawKey);
  const previousKeys = (env.PROJECTS_CREDENTIAL_PREVIOUS_KEYS ?? "")
    .split(",")
    .filter((k) => k.trim() !== "")
    .map((k) => decodeKey("PROJECTS_CREDENTIAL_PREVIOUS_KEYS", k));
  if (previousKeys.some((k) => k.equals(credentialKey))) fail("PROJECTS_CREDENTIAL_PREVIOUS_KEYS", "must not contain the current key");
  return { credentialKey, previousKeys };
}
