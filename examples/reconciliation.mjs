import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { RestClient } from "@siebly/hyperliquid-api";
import { AlertLogger, createWebhookServer, loadConfig } from "../dist/index.js";

// Read-only: never loads a private key or submits an order.
const args = process.argv.slice(2);
const testnet = args.includes("--testnet");
const accountAddress = process.env.HYPERLIQUID_ACCOUNT_ADDRESS?.trim();
if (!accountAddress) {
  throw new Error("Set HYPERLIQUID_ACCOUNT_ADDRESS to a public Hyperliquid account address.");
}
const logPath = process.env.ALERT_LOG_PATH?.trim();
const secret = randomBytes(32).toString("hex");
const network = testnet ? "testnet" : "mainnet";
const config = loadConfig({
  WEBHOOK_SECRET: secret,
  DRY_RUN: "true",
  HYPERLIQUID_TESTNET: String(testnet),
  HYPERLIQUID_ACCOUNT_ADDRESS: accountAddress,
  ALERT_LOG_PATH: logPath || "",
});
const logger = new AlertLogger(logPath || undefined);
if (!logPath) {
  const client = new RestClient({ testnet });
  const fills = await client.getUserFills({ user: accountAddress });
  const latest = new Map();
  for (const fill of [...fills].sort((a, b) => b.time - a.time)) {
    if (!latest.has(fill.oid)) latest.set(fill.oid, fill);
    if (latest.size === 3) break;
  }
  for (const fill of [...latest.values()].reverse()) {
    const status = await client.getOrderStatus({ user: accountAddress, oid: fill.oid });
    const time = status.status === "order" ? status.order.order.timestamp : fill.time;
    await logger.log({
      ts: new Date(time).toISOString(),
      event: "webhook_executed",
      clientIp: "127.0.0.1",
      statusCode: 200,
      action: "market",
      symbol: fill.coin,
      dryRun: false,
      network,
      account: accountAddress,
      orders: [{ oid: fill.oid, role: "order" }],
    });
  }
  console.log("Reading recent public orders because ALERT_LOG_PATH is not set.");
}

const server = createWebhookServer(config, { alertLogger: logger });
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
try {
  const address = server.address();
  assert(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port;
  const response = await fetch(base + "/reconciliation?limit=3", {
    headers: { "X-Webhook-Secret": secret },
  });
  const report = await response.json();
  assert.equal(response.status, 200, JSON.stringify(report));
  for (const alert of report.alerts) {
    console.log(JSON.stringify({
      id: alert.id,
      symbol: alert.symbol,
      status: alert.status,
      orders: alert.orders.map((order) => ({
        oid: order.oid,
        status: order.status,
        filledSize: order.filledSize,
        averageFillPrice: order.averageFillPrice,
        fills: order.fills.length,
      })),
    }));
  }
  console.log(JSON.stringify({ summary: report.summary, fillsTruncated: report.fillsTruncated }));
  const csv = await fetch(base + "/alerts?limit=3&format=csv", {
    headers: { "X-Webhook-Secret": secret },
  });
  assert.equal(csv.status, 200);
  console.log(await csv.text());
} finally {
  await new Promise((resolve) => server.close(resolve));
}
