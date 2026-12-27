import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export function verifySecret(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function getClientIp(req: IncomingMessage, trustProxy = false): string {
  const remote = normaliseIp(req.socket.remoteAddress ?? "");
  // Only honour X-Forwarded-For when a trusted proxy is configured, or when the
  // direct peer is a local or private address (a reverse proxy on the same host
  // or private network). Otherwise any client could spoof the header and bypass ALLOWED_IPS.
  if (trustProxy || isLocalOrPrivate(remote)) {
    const forwarded = req.headers["x-forwarded-for"];
    const header = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (typeof header === "string" && header.trim().length > 0) {
      const first = header.split(",")[0]?.trim();
      if (first) return normaliseIp(first);
    }
  }
  return remote;
}

function normaliseIp(ip: string): string {
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

function isLocalOrPrivate(ip: string): boolean {
  if (ip === "::1" || ip.startsWith("127.")) return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
  const match = /^172\.(\d+)\./.exec(ip);
  if (match && Number(match[1]) >= 16 && Number(match[1]) <= 31) return true;
  const lower = ip.toLowerCase();
  return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:");
}

export function isIpAllowed(clientIp: string, allowedIps: readonly string[]): boolean {
  if (allowedIps.length === 0) return true;
  return allowedIps.includes(clientIp);
}
