import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { AlertNotifier, createWebhookServer, loadConfig, verifyNotification } from "../dist/index.js";

// Uses live public Hyperliquid prices in dry-run mode and a local notification receiver.
const secret = randomBytes(32).toString("hex");
const signingSecret = randomBytes(32).toString("hex");
const received = [];
const receiver = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  const valid = verifyNotification(
    raw,
    String(req.headers["x-tradingview-timestamp"] ?? ""),
    String(req.headers["x-tradingview-signature"] ?? ""),
    signingSecret,
  );
  if (!valid) {
    res.writeHead(401);
    res.end();
    return;
  }
  received.push(JSON.parse(raw));
  res.writeHead(204);
  res.end();
});

const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve("http://127.0.0.1:" + server.address().port));
});
const close = (server) => new Promise((resolve) => server.close(resolve));

const receiverUrl = await listen(receiver);
let server;
let notifier;
try {
  const config = loadConfig({
    WEBHOOK_SECRET: secret,
    DRY_RUN: "true",
    HYPERLIQUID_TESTNET: process.argv.includes("--testnet") ? "true" : "false",
    ALLOWED_COINS: "BTC",
    NOTIFY_WEBHOOK_URL: receiverUrl,
    NOTIFY_WEBHOOK_SECRET: signingSecret,
  });
  notifier = new AlertNotifier(config);
  server = createWebhookServer(config, { notifier });
  const base = await listen(server);
  for (const alert of [
    { action: "market", symbol: "BTC", side: "buy", size: "0.0002" },
    { action: "market", symbol: "ETH", side: "buy", size: "0.01" },
  ]) {
    const response = await fetch(base + "/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Secret": secret },
      body: JSON.stringify(alert),
    });
    const body = await response.json();
    assert.equal(response.status, alert.symbol === "BTC" ? 200 : 422, JSON.stringify(body));
  }
  await notifier.flush();
  assert.equal(received.length, 2);
  console.log(JSON.stringify(received, null, 2));
} finally {
  if (notifier) await notifier.close();
  if (server) await close(server);
  await close(receiver);
}
