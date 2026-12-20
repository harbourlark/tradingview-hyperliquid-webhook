#!/usr/bin/env node
/**
 * End-to-end live mainnet dry-run smoke test for tradingview-hyperliquid-webhook.
 * Requires no private key or exchange account: starts the HTTP server on an ephemeral
 * localhost port in DRY_RUN=true, HYPERLIQUID_TESTNET=false mode and exercises
 * /health, auth rejection, market/limit/close/cancel_cloid routing, and MAX_NOTIONAL_USD.
 */
import assert from "node:assert/strict";
import { createWebhookServer, loadConfig } from "../dist/index.js";

const SECRET = "smoke-test-secret-0123456789abcdef";

const config = loadConfig({
  HOST: "127.0.0.1",
  PORT: "0",
  WEBHOOK_SECRET: SECRET,
  DRY_RUN: "true",
  HYPERLIQUID_TESTNET: "false",
  MAX_NOTIONAL_USD: "500",
  DEFAULT_MAX_SLIPPAGE: "0.01",
});

const server = createWebhookServer(config);

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert(address && typeof address === "object", "Expected TCP server address");
const baseUrl = `http://127.0.0.1:${address.port}`;

async function postWebhook(body, headers = {}) {
  const res = await fetch(`${baseUrl}/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

try {
  // 1. Live mainnet health check
  const healthRes = await fetch(`${baseUrl}/health`);
  const health = await healthRes.json();
  assert.equal(healthRes.status, 200, "GET /health should return 200");
  assert.equal(health.status, "ok");
  assert.equal(health.network, "mainnet");
  assert.equal(health.dryRun, true);
  assert(health.marketsCount > 50, `Expected >50 Hyperliquid markets, got ${health.marketsCount}`);
  console.log(`[1/6] GET /health ok (mainnet, ${health.marketsCount} markets)`);

  // 2. Reject invalid secret
  const badAuth = await postWebhook({
    secret: "wrong-secret",
    action: "market",
    symbol: "BTC",
    side: "buy",
    size: "0.001",
  });
  assert.equal(badAuth.status, 401, "Invalid secret should return 401");
  console.log("[2/6] Invalid webhook secret rejected with 401");

  // 3. Dry-run market order via X-Webhook-Secret header
  const marketRes = await postWebhook(
    { action: "market", symbol: "BTC", side: "buy", size: "0.001", leverage: 3, marginMode: "cross" },
    { "X-Webhook-Secret": SECRET },
  );
  assert.equal(marketRes.status, 200, `Market dry-run failed: ${JSON.stringify(marketRes.json)}`);
  assert.equal(marketRes.json.ok, true);
  assert.equal(marketRes.json.result.dryRun, true);
  assert.equal(marketRes.json.result.symbol, "BTC");
  assert(Number(marketRes.json.result.midPrice) > 0, "Expected live BTC midPrice");
  console.log(
    `[3/6] Market dry-run BTC ok (assetIndex=${marketRes.json.result.assetIndex}, mid=${marketRes.json.result.midPrice}, estNotional=$${marketRes.json.result.estimatedNotionalUsd.toFixed(2)})`,
  );

  // 4. Dry-run post-only limit order via body secret
  const limitRes = await postWebhook({
    secret: SECRET,
    action: "limit",
    symbol: "ETH",
    side: "sell",
    size: "0.05",
    price: "2000",
    postOnly: true,
    timeInForce: "GTC",
  });
  assert.equal(limitRes.status, 200, `Limit dry-run failed: ${JSON.stringify(limitRes.json)}`);
  assert.equal(limitRes.json.result.symbol, "ETH");
  assert.equal(limitRes.json.result.estimatedNotionalUsd, 100);
  console.log(`[4/6] Limit dry-run ETH ok (estNotional=$${limitRes.json.result.estimatedNotionalUsd})`);

  // 5. MAX_NOTIONAL_USD guardrail enforcement
  const capRes = await postWebhook(
    { action: "market", symbol: "BTC", side: "buy", size: "10" },
    { "X-Webhook-Secret": SECRET },
  );
  assert.equal(capRes.status, 500, "Order exceeding MAX_NOTIONAL_USD should be rejected");
  assert(String(capRes.json.error).includes("MAX_NOTIONAL_USD"), "Expected MAX_NOTIONAL_USD error");
  console.log(`[5/6] MAX_NOTIONAL_USD guardrail enforced (${capRes.json.error})`);

  // 6. Dry-run close and cancel_cloid actions
  const closeRes = await postWebhook(
    { action: "close", symbol: "BTC" },
    { "X-Webhook-Secret": SECRET },
  );
  assert.equal(closeRes.status, 200);
  const cancelRes = await postWebhook(
    { action: "cancel_cloid", symbol: "ETH", clientOrderId: "0x00000000000000000000000000000001" },
    { "X-Webhook-Secret": SECRET },
  );
  assert.equal(cancelRes.status, 200);
  console.log("[6/6] Close and cancel_cloid dry-runs ok");

  console.log("All 6 live mainnet smoke checks passed.");
} finally {
  await new Promise((resolve) => server.close(resolve));
}
