// Client IP for the failure limiter (R9c, D9). Same hop-count derivation as accounts/'s own copy, never imported.
// FAILS CLOSED: `trustedProxyCount === 0` (the default) means the socket address, and a missing or too-short
// `X-Forwarded-For` also falls back to the socket address; a raw header entry is never trusted on its own.
import type { IncomingMessage } from "node:http";

export function clientIpFrom(req: IncomingMessage, trustedProxyCount: number): string {
  const socketAddress = req.socket.remoteAddress ?? "unknown";
  if (trustedProxyCount <= 0) return socketAddress;
  const raw = req.headers["x-forwarded-for"];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (header === undefined) return socketAddress;
  const hops = header.split(",").map((h) => h.trim()).filter((h) => h.length > 0);
  if (hops.length < trustedProxyCount) return socketAddress;
  return hops[hops.length - trustedProxyCount] ?? socketAddress;
}
