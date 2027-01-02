import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { getClientIp, isIpAllowed, verifySecret } from "./auth.js";
import type { ServerConfig } from "./config.js";
import { AlertDeduplicator } from "./dedupe.js";
import {
  ExchangeRejectionError,
  GuardrailError,
  HyperliquidWebhookExecutor,
  PartialBracketError,
  PartialPositionError,
  WebhookInputError,
} from "./executor.js";
import type { ProtectiveExit } from "./bracket.js";
import { AlertLogger, type AlertLogEntry } from "./logger.js";
import { AlertReconciler, collectRecordedOrders } from "./reconciliation.js";
import { handleAuditRequest, isAuditRoute } from "./audit-api.js";
import { ServerMetrics } from "./metrics.js";
import { parseWebhookPayload } from "./schema.js";
import { AlertNotifier, handleNotificationRequest, isNotificationRoute, registerNotifier } from "./notifications.js";

const MAX_BODY_BYTES = 16 * 1024;
export const PACKAGE_VERSION = "1.1.0";

export interface WebhookServerDependencies {
  executor?: HyperliquidWebhookExecutor;
  deduplicator?: AlertDeduplicator;
  metrics?: ServerMetrics;
  alertLogger?: AlertLogger;
  reconciler?: AlertReconciler;
  notifier?: AlertNotifier;
}

function sendJson(res: ServerResponse, statusCode: number, body: object): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body too large.");
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw new Error("Empty request body.");
  }
  return JSON.parse(raw);
}

export function createWebhookServer(
  config: ServerConfig,
  deps: WebhookServerDependencies = {},
): Server {
  const executor = deps.executor ?? new HyperliquidWebhookExecutor(config);
  const deduplicator = deps.deduplicator ?? new AlertDeduplicator(config.dedupeWindowMs);
  const metrics = deps.metrics ?? new ServerMetrics();
  const context = {
    dryRun: config.dryRun,
    network: config.testnet ? "testnet" as const : "mainnet" as const,
    ...(config.accountAddress ? { account: config.accountAddress } : {}),
  };
  const sourceLogger = deps.alertLogger ?? new AlertLogger(config.alertLogPath, context);
  const reconciler = deps.reconciler ?? new AlertReconciler(config);
  const notifier = deps.notifier ?? new AlertNotifier(config);

  const server = createServer(async (req, res) => {
    let authenticated = false;
    const alertLogger = {
      async log(entry: AlertLogEntry) {
        const record = { ...context, ...entry };
        const id = await sourceLogger.log(record);
        if (authenticated) {
          try {
            notifier.notify(record, id);
          } catch {
            console.error(JSON.stringify({ ts: new Date().toISOString(), event: "notification_enqueue_failed", recordId: id }));
          }
        }
        return id;
      },
    };
    const url = req.url?.split("?")[0] ?? "/";

    if (req.method === "GET" && url === "/health") {
      try {
        const health = await executor.checkHealth();
        sendJson(res, 200, {
          status: "ok",
          version: PACKAGE_VERSION,
          dryRun: config.dryRun,
          uptimeSec: metrics.getUptimeSec(),
          counts: metrics.getCounts(),
          ...health,
        });
      } catch (err) {
        sendJson(res, 503, {
          status: "error",
          version: PACKAGE_VERSION,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (req.method === "GET" && url === "/metrics") {
      const snapshot = metrics.snapshot(config, deduplicator.activeCount(), PACKAGE_VERSION);
      sendJson(res, 200, snapshot);
      return;
    }

    if (isNotificationRoute(url)) {
      handleNotificationRequest(req, res, url, config, notifier);
      return;
    }

    if (isAuditRoute(req, url)) {
      await handleAuditRequest(req, res, url, config, sourceLogger, reconciler);
      return;
    }

    if (req.method !== "POST" || url !== "/webhook") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    metrics.record("received");

    const clientIp = getClientIp(req, config.trustProxy);
    if (!isIpAllowed(clientIp, config.allowedIps)) {
      metrics.record("authRejected");
      await alertLogger.log({
        ts: new Date().toISOString(),
        event: "webhook_auth_rejected",
        clientIp,
        statusCode: 403,
        error: "IP address not allowed",
      });
      sendJson(res, 403, { error: "IP address not allowed" });
      return;
    }

    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Invalid JSON body";
      metrics.record("invalidPayload");
      await alertLogger.log({
        ts: new Date().toISOString(),
        event: "webhook_invalid_payload",
        clientIp,
        statusCode: 400,
        error: message,
      });
      sendJson(res, 400, { error: message });
      return;
    }

    let payload;
    try {
      payload = parseWebhookPayload(rawBody);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Invalid webhook payload";
      metrics.record("invalidPayload");
      await alertLogger.log({
        ts: new Date().toISOString(),
        event: "webhook_invalid_payload",
        clientIp,
        statusCode: 400,
        error: message,
      });
      sendJson(res, 400, { error: message });
      return;
    }

    const headerSecret =
      typeof req.headers["x-webhook-secret"] === "string"
        ? req.headers["x-webhook-secret"]
        : undefined;

    if (!verifySecret(headerSecret ?? payload.secret, config.webhookSecret)) {
      metrics.record("authRejected");
      await alertLogger.log({
        ts: new Date().toISOString(),
        event: "webhook_auth_rejected",
        clientIp,
        statusCode: 401,
        action: payload.action,
        symbol: payload.symbol,
        alertId: payload.alertId,
        error: "Invalid webhook secret",
      });
      sendJson(res, 401, { error: "Invalid webhook secret" });
      return;
    }

    authenticated = true;
    const dedupeDecision = deduplicator.checkAndClaim(payload);
    if (!dedupeDecision.allowed) {
      const error = "Duplicate alert ignored within deduplication window.";
      metrics.record("duplicateRejected");
      const ts = new Date().toISOString();
      console.warn(
        JSON.stringify({
          ts,
          event: "webhook_duplicate",
          clientIp,
          action: payload.action,
          symbol: payload.symbol,
          alertId: payload.alertId,
          dedupeKey: dedupeDecision.key,
          retryAfterMs: dedupeDecision.retryAfterMs,
        }),
      );
      await alertLogger.log({
        ts,
        event: "webhook_duplicate",
        clientIp,
        statusCode: 409,
        action: payload.action,
        symbol: payload.symbol,
        alertId: payload.alertId,
        dedupeKey: dedupeDecision.key,
        error,
      });
      sendJson(res, 409, {
        ok: false,
        duplicate: true,
        dedupeKey: dedupeDecision.key,
        retryAfterMs: dedupeDecision.retryAfterMs,
        error,
      });
      return;
    }

    try {
      const result = await executor.execute(payload);
      metrics.record("executed");
      const exitLogs: ProtectiveExit[] | undefined = result.protectiveExits?.exits;
      if (result.dryRun) {
        metrics.record("dryRunExecuted");
      }
      const candidatePrice = Number(result.midPrice);
      const referencePrice =
        result.midPrice !== undefined && Number.isFinite(candidatePrice) && candidatePrice > 0
          ? candidatePrice
          : undefined;
      const ts = new Date().toISOString();
      console.log(
        JSON.stringify({
          ts,
          event: "webhook_executed",
          clientIp,
          dryRun: result.dryRun,
          network: result.network,
          action: result.action,
          symbol: result.symbol,
          alertId: result.alertId,
          dedupeKey: dedupeDecision.key,
          estimatedNotionalUsd: result.estimatedNotionalUsd,
          vwapFillPrice: result.orderBookSimulation?.vwapFillPrice,
          spreadBps: result.orderBookSimulation?.spreadBps,
          estimatedSlippageBps: result.orderBookSimulation?.estimatedSlippageBps,
          ...(exitLogs ? { protectiveExits: exitLogs } : {}),
          ...(result.position ? { position: result.position } : {}),
          ...(result.warnings ? { warnings: result.warnings } : {}),
        }),
      );
      const recordId = await alertLogger.log({
        orders: collectRecordedOrders({
          action: result.action,
          orderResponse: result.orderResponse,
          position: result.position,
          protective: Boolean(result.protectiveExits),
        }),
        ...(payload.clientOrderId && payload.action !== "cancel_cloid" ? { clientOrderId: payload.clientOrderId } : {}),
        ...(referencePrice !== undefined ? { referencePrice } : {}),
        ts,
        event: "webhook_executed",
        clientIp,
        statusCode: 200,
        action: result.action,
        symbol: result.symbol,
        alertId: result.alertId,
        dedupeKey: dedupeDecision.key,
        dryRun: result.dryRun,
        network: result.network,
        estimatedNotionalUsd: result.estimatedNotionalUsd,
        vwapFillPrice: result.orderBookSimulation?.vwapFillPrice,
        spreadBps: result.orderBookSimulation?.spreadBps,
        estimatedSlippageBps: result.orderBookSimulation?.estimatedSlippageBps,
        ...(exitLogs ? { protectiveExits: exitLogs } : {}),
        ...(result.position ? { position: result.position } : {}),
        ...(result.warnings ? { warnings: result.warnings } : {}),
      });
      res.setHeader("X-Alert-Record-ID", recordId);
      sendJson(res, 200, { ok: true, dedupeKey: dedupeDecision.key, result });
    } catch (err) {
      const ts = new Date().toISOString();

      if (err instanceof PartialBracketError) {
        // Retain the deduplication key because part of the alert may already be live.
        metrics.record("failed");
        console.error(
          JSON.stringify({
            ts,
            event: "webhook_failed",
            clientIp,
            action: payload.action,
            symbol: payload.symbol,
            alertId: payload.alertId,
            code: err.code,
            error: err.message,
            protectiveExits: err.protectiveExits.exits,
          }),
        );
        await alertLogger.log({
          ts,
          event: "webhook_failed",
          clientIp,
          statusCode: err.statusCode,
          action: payload.action,
          symbol: payload.symbol,
          alertId: payload.alertId,
          dedupeKey: dedupeDecision.key,
          code: err.code,
          error: err.message,
          protectiveExits: err.protectiveExits.exits,
          orders: collectRecordedOrders({
            action: payload.action,
            orderResponse: err.orderResponse,
            protective: true,
          }),
        });
        sendJson(res, err.statusCode, {
          ok: false,
          code: err.code,
          error: err.message,
          protectiveExits: err.protectiveExits,
          orderResponse: err.orderResponse,
        });
        return;
      }

      if (err instanceof PartialPositionError) {
        // Retain the deduplication key because an exchange request may already have taken effect.
        metrics.record("failed");
        const failure = {
          ts,
          event: "webhook_failed" as const,
          clientIp,
          action: payload.action,
          symbol: payload.symbol,
          alertId: payload.alertId,
          code: err.code,
          error: err.message,
          position: err.position,
        };
        console.error(JSON.stringify(failure));
        await alertLogger.log({ ...failure, statusCode: err.statusCode, dedupeKey: dedupeDecision.key });
        sendJson(res, err.statusCode, {
          ok: false,
          code: err.code,
          error: err.message,
          position: err.position,
        });
        return;
      }

      deduplicator.release(dedupeDecision.key);

      if (err instanceof WebhookInputError) {
        metrics.record("invalidPayload");
        await alertLogger.log({
          ts,
          event: "webhook_invalid_payload",
          clientIp,
          statusCode: err.statusCode,
          action: payload.action,
          symbol: payload.symbol,
          alertId: payload.alertId,
          error: err.message,
        });
        sendJson(res, err.statusCode, { ok: false, error: err.message });
        return;
      }

      if (err instanceof GuardrailError || err instanceof ExchangeRejectionError) {
        const code = err instanceof GuardrailError ? err.code : "EXCHANGE_REJECTED";
        metrics.record(err instanceof GuardrailError ? "guardrailRejected" : "failed");
        console.warn(
          JSON.stringify({
            ts,
            event: "webhook_guardrail_rejected",
            clientIp,
            action: payload.action,
            symbol: payload.symbol,
            alertId: payload.alertId,
            code,
            error: err.message,
          }),
        );
        await alertLogger.log({
          ts,
          event: "webhook_guardrail_rejected",
          clientIp,
          statusCode: err.statusCode,
          action: payload.action,
          symbol: payload.symbol,
          alertId: payload.alertId,
          code,
          error: err.message,
        });
        sendJson(res, err.statusCode, { ok: false, code, error: err.message });
        return;
      }

      const message = err instanceof Error ? err.message : String(err);
      metrics.record("failed");
      console.error(
        JSON.stringify({
          ts,
          event: "webhook_failed",
          clientIp,
          action: payload.action,
          symbol: payload.symbol,
          alertId: payload.alertId,
          error: message,
        }),
      );
      await alertLogger.log({
        ts,
        event: "webhook_failed",
        clientIp,
        statusCode: 500,
        action: payload.action,
        symbol: payload.symbol,
        alertId: payload.alertId,
        error: message,
        ...(!config.dryRun && payload.clientOrderId && payload.action !== "cancel_cloid"
          ? { clientOrderId: payload.clientOrderId }
          : {}),
      });
      sendJson(res, 500, { ok: false, error: message });
    }
  });
  registerNotifier(server, notifier);
  return server;
}
