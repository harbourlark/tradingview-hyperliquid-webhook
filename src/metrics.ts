import type { ServerConfig } from "./config.js";

export interface AlertCounts {
  received: number;
  executed: number;
  dryRunExecuted: number;
  duplicateRejected: number;
  guardrailRejected: number;
  authRejected: number;
  invalidPayload: number;
  failed: number;
}

export interface MetricsSnapshot {
  status: "ok";
  version: string;
  dryRun: boolean;
  network: "testnet" | "mainnet";
  startedAt: string;
  uptimeSec: number;
  dedupeWindowMs: number;
  activeDedupeKeys: number;
  allowedCoins: string[];
  maxNotionalUsd: number;
  alertLogEnabled: boolean;
  counts: AlertCounts;
}

export class ServerMetrics {
  private readonly startedAtMs: number;
  private readonly counts: AlertCounts = {
    received: 0,
    executed: 0,
    dryRunExecuted: 0,
    duplicateRejected: 0,
    guardrailRejected: 0,
    authRejected: 0,
    invalidPayload: 0,
    failed: 0,
  };

  constructor(startedAtMs = Date.now()) {
    this.startedAtMs = startedAtMs;
  }

  record<K extends keyof AlertCounts>(field: K): void {
    this.counts[field] += 1;
  }

  getCounts(): AlertCounts {
    return { ...this.counts };
  }

  getUptimeSec(now = Date.now()): number {
    return Math.max(0, Math.floor((now - this.startedAtMs) / 1000));
  }

  snapshot(config: ServerConfig, activeDedupeKeys: number, version: string, now = Date.now()): MetricsSnapshot {
    return {
      status: "ok",
      version,
      dryRun: config.dryRun,
      network: config.testnet ? "testnet" : "mainnet",
      startedAt: new Date(this.startedAtMs).toISOString(),
      uptimeSec: this.getUptimeSec(now),
      dedupeWindowMs: config.dedupeWindowMs,
      activeDedupeKeys,
      allowedCoins: [...config.allowedCoins],
      maxNotionalUsd: config.maxNotionalUsd,
      alertLogEnabled: Boolean(config.alertLogPath),
      counts: this.getCounts(),
    };
  }
}
