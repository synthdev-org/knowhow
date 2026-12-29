// Resolves a caller-supplied group reference (an id, or a name) against the caller's OWN groups only (plan-memory-groups.md D5).
// A reference that matches none of them, including a real group the caller is not in, is the same `null`: no existence oracle.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function resolveGroupRef(own: readonly { id: string; name: string }[], ref: string): string | null {
  const wanted = ref.trim();
  if (wanted === "") return null;
  if (UUID.test(wanted.toLowerCase())) return own.find((g) => g.id === wanted.toLowerCase())?.id ?? null;
  const byName = own.filter((g) => g.name.toLowerCase() === wanted.toLowerCase());
  const [only, ...rest] = byName;
  return only !== undefined && rest.length === 0 ? only.id : null; // names are unique per tenant (case-insensitive), so >1 cannot happen; fail closed anyway
}
