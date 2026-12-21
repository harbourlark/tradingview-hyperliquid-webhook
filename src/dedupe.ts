import { createHash } from "node:crypto";
import type { WebhookPayload } from "./schema.js";

const MAX_TRACKED_KEYS = 10_000;

export type DedupeDecision =
  | { allowed: true; key: string }
  | { allowed: false; key: string; retryAfterMs: number };

function serialiseCanonicalPayload(payload: WebhookPayload): string {
  const entries = Object.entries(payload)
    .filter(([key, value]) => key !== "secret" && value !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(Object.fromEntries(entries));
}

export function buildDedupeKey(payload: WebhookPayload): string {
  if (payload.alertId) {
    return `id:${payload.alertId}`;
  }
  const digest = createHash("sha256")
    .update(serialiseCanonicalPayload(payload))
    .digest("hex")
    .slice(0, 24);
  return `hash:${digest}`;
}

export class AlertDeduplicator {
  private readonly windowMs: number;
  private readonly seen = new Map<string, number>();

  constructor(windowMs: number) {
    this.windowMs = Math.max(0, windowMs);
  }

  get enabled(): boolean {
    return this.windowMs > 0;
  }

  prune(now = Date.now()): void {
    for (const [key, expiresAt] of this.seen.entries()) {
      if (expiresAt <= now) {
        this.seen.delete(key);
      }
    }
  }

  checkAndClaim(payload: WebhookPayload, now = Date.now()): DedupeDecision {
    const key = buildDedupeKey(payload);
    if (!this.enabled) {
      return { allowed: true, key };
    }

    this.prune(now);

    const existingExpiry = this.seen.get(key);
    if (existingExpiry !== undefined && existingExpiry > now) {
      return {
        allowed: false,
        key,
        retryAfterMs: existingExpiry - now,
      };
    }

    if (this.seen.size >= MAX_TRACKED_KEYS) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey !== undefined) {
        this.seen.delete(oldestKey);
      }
    }

    this.seen.set(key, now + this.windowMs);
    return { allowed: true, key };
  }

  release(key: string): void {
    this.seen.delete(key);
  }

  activeCount(now = Date.now()): number {
    this.prune(now);
    return this.seen.size;
  }
}
