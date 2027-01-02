#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { createWebhookServer, PACKAGE_VERSION } from "./server.js";
import { getNotifier } from "./notifications.js";

export {
  AlertNotifier,
  formatNotification,
  loadNotificationConfig,
  signNotification,
  verifyNotification,
  type NotificationConfig,
  type NotificationDelivery,
  type NotificationRecord,
  type NotificationChannel,
  type NotificationEvent,
} from "./notifications.js";

export {
  prepareEntryBrackets,
  preparePositionExits,
  roundPerpPrice,
  type ProtectiveExit,
  type ProtectiveExitPlan,
  type PreparedBrackets,
} from "./bracket.js";
export { planPosition, PositionInputError, type PositionPlan, type PositionOrder } from "./position.js";
export type { SetPositionPayload } from "./schema.js";
export { simulateOrderBookFill, type OrderBookSimulation } from "./book.js";
export { loadConfig, type ServerConfig } from "./config.js";
export { AlertDeduplicator, buildDedupeKey, type DedupeDecision } from "./dedupe.js";
export {
  ExchangeRejectionError,
  GuardrailError,
  HyperliquidWebhookExecutor,
  PartialBracketError,
  PartialPositionError,
  type PositionExecution,
  WebhookInputError,
  type ExecutionResult,
  type GuardrailCode,
  type HyperliquidRestClientLike,
} from "./executor.js";
export {
  AlertLogger,
  AlertHistoryQueryError,
  historyToCsv,
  parseAlertHistoryQuery,
  type AlertLogEntry,
  type AlertHistoryQuery,
  type AlertHistoryPage,
  type RecordedOrder,
} from "./logger.js";
export {
  AlertReconciler,
  ReconciliationConfigError,
  collectRecordedOrders,
  type ReconciliationClient,
  type ReconciliationReport,
  type ReconciledAlert,
  type ReconciledOrder,
} from "./reconciliation.js";
export { ServerMetrics, type AlertCounts, type MetricsSnapshot } from "./metrics.js";
export { parseWebhookPayload, type ProtectiveExitFields, type WebhookPayload } from "./schema.js";
export { createWebhookServer, PACKAGE_VERSION, type WebhookServerDependencies } from "./server.js";

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const config = loadConfig();
  const server = createWebhookServer(config);

  server.listen(config.port, config.host, () => {
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        event: "server_started",
        version: PACKAGE_VERSION,
        host: config.host,
        port: config.port,
        testnet: config.testnet,
        dryRun: config.dryRun,
        maxNotionalUsd: config.maxNotionalUsd,
        allowedCoins: config.allowedCoins,
        dedupeWindowMs: config.dedupeWindowMs,
        alertLogEnabled: Boolean(config.alertLogPath),
        ipAllowlistEnabled: config.allowedIps.length > 0,
      }),
    );
  });

  const shutdown = (signal: string) => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), event: "server_stopping", signal }));
    server.close(() => {
      const notifier = getNotifier(server);
      if (!notifier?.enabled) process.exit(0);
      const timer = setTimeout(() => process.exit(0), 10000);
      void notifier.close().finally(() => {
        clearTimeout(timer);
        process.exit(0);
      });
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
