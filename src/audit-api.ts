import type { IncomingMessage, ServerResponse } from "node:http";
import { verifySecret } from "./auth.js";
import type { ServerConfig } from "./config.js";
import {
  AlertHistoryQueryError,
  historyToCsv,
  parseAlertHistoryQuery,
  type AlertLogger,
} from "./logger.js";
import { ReconciliationConfigError, type AlertReconciler } from "./reconciliation.js";

export function isAuditRoute(req: IncomingMessage, path: string): boolean {
  return req.method === "GET" &&
    (path === "/alerts" || path === "/reconciliation" || /^\/alerts\/[^/]+\/reconciliation$/.test(path));
}

function json(res: ServerResponse, status: number, body: object): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

function csv(res: ServerResponse, text: string, filename: string): void {
  res.writeHead(200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": 'attachment; filename="' + filename + '"',
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

export async function handleAuditRequest(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  config: ServerConfig,
  logger: AlertLogger,
  reconciler: AlertReconciler,
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const secret = req.headers["x-webhook-secret"];
  if (!verifySecret(typeof secret === "string" ? secret : undefined, config.auditSecret || config.webhookSecret)) {
    json(res, 401, { ok: false, error: "Missing or invalid audit secret." });
    return;
  }
  try {
    const params = new URL(req.url ?? "/", "http://localhost").searchParams;
    const format = params.get("format") ?? "json";
    if (format !== "json" && format !== "csv") {
      throw new AlertHistoryQueryError("format must be json or csv.");
    }
    let page;
    const single = path.match(/^\/alerts\/([^/]+)\/reconciliation$/);
    if (single) {
      for (const key of params.keys()) {
        if (key !== "format" || params.getAll(key).length > 1) {
          throw new AlertHistoryQueryError('Unsupported or repeated query parameter "' + key + '".');
        }
      }
      let id: string;
      try {
        id = decodeURIComponent(single[1] ?? "");
      } catch {
        throw new AlertHistoryQueryError("Invalid alert record ID.");
      }
      page = await logger.query({ id, limit: 1 });
      if (page.entries.length === 0) {
        json(res, 404, { ok: false, error: "Alert record not found." });
        return;
      }
    } else {
      page = await logger.query(parseAlertHistoryQuery(params, {
        extra: ["format"],
        ...(path === "/reconciliation" ? { defaultLimit: 10, maxLimit: 25 } : {}),
      }));
    }
    const pagination = {
      total: page.total,
      limit: page.limit,
      offset: page.offset,
      nextOffset: page.nextOffset,
      malformedLines: page.malformedLines,
      source: page.source,
    };
    if (page.nextOffset !== null) res.setHeader("X-Next-Offset", String(page.nextOffset));

    if (path === "/alerts") {
      if (format === "csv") {
        csv(res, historyToCsv(page.entries.map((entry) => ({
          ...entry,
          orderIds: entry.orders?.map((order) => order.oid).join(" "),
        })), [
          "id", "ts", "event", "statusCode", "network", "dryRun", "action", "symbol",
          "alertId", "orderIds", "clientOrderId", "estimatedNotionalUsd", "referencePrice", "code", "error",
        ]), "tradingview-alerts.csv");
      } else {
        json(res, 200, { ok: true, ...pagination, entries: page.entries });
      }
      return;
    }

    const report = await reconciler.reconcile(page.entries);
    if (format === "csv") {
      const rows: Record<string, unknown>[] = [];
      for (const alert of report.alerts) {
        const common = {
          id: alert.id,
          alertId: alert.alertId,
          ts: alert.ts,
          symbol: alert.symbol,
          action: alert.action,
          reconciliation: alert.status,
          message: alert.message,
          referencePrice: alert.referencePrice,
          fillsTruncated: report.fillsTruncated,
        };
        if (alert.orders.length === 0) rows.push(common);
        for (const order of alert.orders) {
          rows.push({
            ...common,
            oid: order.oid,
            role: order.role,
            orderStatus: order.status,
            side: order.side,
            originalSize: order.originalSize,
            remainingSize: order.remainingSize,
            filledSize: order.filledSize,
            averageFillPrice: order.averageFillPrice,
            filledNotionalUsd: order.filledNotionalUsd,
            slippageBps: order.slippageBps,
            closedPnl: order.closedPnl,
          });
        }
      }
      res.setHeader("X-Fills-Truncated", String(report.fillsTruncated));
      csv(res, historyToCsv(rows, [
        "id", "alertId", "ts", "symbol", "action", "reconciliation", "message", "referencePrice",
        "oid", "role", "orderStatus", "side", "originalSize", "remainingSize", "filledSize",
        "averageFillPrice", "filledNotionalUsd", "slippageBps", "closedPnl", "fillsTruncated",
      ]), "hyperliquid-reconciliation.csv");
    } else {
      json(res, 200, { ok: true, ...pagination, ...report });
    }
  } catch (err) {
    const status = err instanceof AlertHistoryQueryError || err instanceof ReconciliationConfigError ? 400 : 502;
    json(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
