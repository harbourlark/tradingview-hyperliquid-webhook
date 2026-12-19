import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { getClientIp, isIpAllowed, verifySecret } from "./auth.js";
import type { ServerConfig } from "./config.js";
import { HyperliquidWebhookExecutor } from "./executor.js";
import { parseWebhookPayload } from "./schema.js";

const MAX_BODY_BYTES = 16 * 1024;

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>): void {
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

export function createWebhookServer(config: ServerConfig): Server {
  const executor = new HyperliquidWebhookExecutor(config);

  return createServer(async (req, res) => {
    const url = req.url?.split("?")[0] ?? "/";

    if (req.method === "GET" && url === "/health") {
      try {
        const health = await executor.checkHealth();
        sendJson(res, 200, {
          status: "ok",
          dryRun: config.dryRun,
          ...health,
        });
      } catch (err) {
        sendJson(res, 503, {
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (req.method !== "POST" || url !== "/webhook") {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const clientIp = getClientIp(req);
    if (!isIpAllowed(clientIp, config.allowedIps)) {
      sendJson(res, 403, { error: "IP address not allowed" });
      return;
    }

    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : "Invalid JSON body",
      });
      return;
    }

    let payload;
    try {
      payload = parseWebhookPayload(rawBody);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : "Invalid webhook payload",
      });
      return;
    }

    const headerSecret =
      typeof req.headers["x-webhook-secret"] === "string"
        ? req.headers["x-webhook-secret"]
        : undefined;

    if (!verifySecret(headerSecret ?? payload.secret, config.webhookSecret)) {
      sendJson(res, 401, { error: "Invalid webhook secret" });
      return;
    }

    try {
      const result = await executor.execute(payload);
      console.log(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: "webhook_executed",
          clientIp,
          dryRun: result.dryRun,
          network: result.network,
          action: result.action,
          symbol: result.symbol,
          estimatedNotionalUsd: result.estimatedNotionalUsd,
        }),
      );
      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: "webhook_failed",
          clientIp,
          action: payload.action,
          symbol: payload.symbol,
          error: message,
        }),
      );
      sendJson(res, 500, { ok: false, error: message });
    }
  });
}
