import type { ProtectiveExit } from "./bracket.js";
import type { PositionExecution } from "./executor.js";

import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export interface AlertLogEntry {
  ts: string;
  event:
    | "webhook_executed"
    | "webhook_duplicate"
    | "webhook_guardrail_rejected"
    | "webhook_failed"
    | "webhook_auth_rejected"
    | "webhook_invalid_payload";
  clientIp: string;
  statusCode: number;
  action?: string;
  symbol?: string;
  alertId?: string;
  dedupeKey?: string;
  dryRun?: boolean;
  network?: "testnet" | "mainnet";
  estimatedNotionalUsd?: number;
  vwapFillPrice?: number;
  spreadBps?: number;
  estimatedSlippageBps?: number;
  protectiveExits?: ProtectiveExit[];
  position?: PositionExecution;
  warnings?: string[];
  code?: string;
  error?: string;
}

export class AlertLogger {
  private readonly filePath?: string;
  private dirPrepared = false;

  constructor(filePath?: string) {
    this.filePath = filePath;
  }

  async log(entry: AlertLogEntry): Promise<void> {
    if (!this.filePath) return;
    try {
      if (!this.dirPrepared) {
        await mkdir(dirname(this.filePath), { recursive: true });
        this.dirPrepared = true;
      }
      await appendFile(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: "alert_log_write_failed",
          filePath: this.filePath,
          error: message,
        }),
      );
    }
  }
}
