// A pure IPv4/IPv6 literal check, so the domain does not import `node:net`. Accepts what `net.isIP` accepts: a dotted quad without leading zeros,
// or IPv6 (`::` compression, an embedded dotted quad as the last 32 bits, an optional `%zone`). shortcut: bounded at the 45 characters of the audit `clientIp` field.
export const MAX_IP_LENGTH = 45;

const OCTET = /^(?:0|[1-9]\d{0,2})$/;
const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;
const ZONE = /^[0-9a-zA-Z.:-]+$/;

function ipv4(s: string): boolean {
  const parts = s.split(".");
  return parts.length === 4 && parts.every((p) => OCTET.test(p) && Number(p) <= 255);
}

function ipv6(input: string): boolean {
  let s = input;
  const zoneAt = s.indexOf("%");
  if (zoneAt >= 0) {
    if (!ZONE.test(s.slice(zoneAt + 1))) return false;
    s = s.slice(0, zoneAt);
  }
  const halves = s.split("::");
  if (halves.length > 2) return false;
  const groups = halves.map((h) => (h === "" ? [] : h.split(":")));
  const flat = groups.flat();
  let count = flat.length;
  // The dotted quad stands for the last 32 bits, so it counts only at the very end (`1.2.3.4::` has it before the `::` and is no address).
  const lastHalf = groups[groups.length - 1] ?? [];
  const last = lastHalf[lastHalf.length - 1];
  if (last !== undefined && last.includes(".")) {
    if (!ipv4(last)) return false;
    flat.pop();
    count += 1; // the quad is two groups
  }
  if (!flat.every((g) => HEX_GROUP.test(g))) return false;
  return halves.length === 2 ? count <= 7 : count === 8;
}

export function isIpAddress(s: string): boolean {
  if (s.length === 0 || s.length > MAX_IP_LENGTH) return false;
  return s.includes(":") ? ipv6(s) : ipv4(s);
}
