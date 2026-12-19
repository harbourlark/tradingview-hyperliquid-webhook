import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export function verifySecret(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function getClientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim().length > 0) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return normaliseIp(first);
  }
  return normaliseIp(req.socket.remoteAddress ?? "");
}

function normaliseIp(ip: string): string {
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

export function isIpAllowed(clientIp: string, allowedIps: readonly string[]): boolean {
  if (allowedIps.length === 0) return true;
  return allowedIps.includes(clientIp);
}
