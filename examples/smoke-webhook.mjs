import assert from "node:assert/strict";
import { createWebhookServer, loadConfig } from "../dist/index.js";

const SECRET = "smoke-check-secret-hyperliquid-tv";

const config = loadConfig({
  HOST: "127.0.0.1",
  PORT: "0",
  WEBHOOK_SECRET: SECRET,
  HYPERLIQUID_TESTNET: "false",
  DRY_RUN: "true",
  MAX_NOTIONAL_USD: "500",
  ALLOWED_COINS: "BTC,ETH",
  DEDUPE_WINDOW_MS: "60000",
});

const server = createWebhookServer(config);

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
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
  assert.equal(healthRes.status, 200);
  assert.equal(health.ok, true);
  assert.equal(health.network, "mainnet");
  assert.equal(health.dryRun, true);
  assert(health.marketsCount > 100, `Expected >100 mainnet markets, got ${health.marketsCount}`);
  console.log(`[1/8] /health ok (network=${health.network}, markets=${health.marketsCount})`);

  // 2. Reject invalid secret
  const unauthRes = await postWebhook({ action: "market", symbol: "BTC", side: "buy", size: "0.001" });
  assert.equal(unauthRes.status, 401);
  console.log("[2/8] Unauthorized webhook rejected with 401");

  // 3. Dry-run market buy BTC with live L2 order book simulation
  const mktRes = await postWebhook(
    { action: "market", symbol: "BTC", side: "buy", size: "0.001", leverage: 3, alertId: "smoke-btc-1" },
    { "X-Webhook-Secret": SECRET },
  );
  assert.equal(mktRes.status, 200);
  assert.equal(mktRes.json.ok, true);
  assert.equal(mktRes.json.result.dryRun, true);
  assert.equal(mktRes.json.result.symbol, "BTC");
  const sim = mktRes.json.result.orderBookSimulation;
  assert(sim && sim.vwapFillPrice > 0, "Expected live L2 order book simulation");
  console.log(
    `[3/8] Market dry-run BTC ok (bestBid=${sim.bestBid}, bestAsk=${sim.bestAsk}, vwap=${sim.vwapFillPrice}, spreadBps=${sim.spreadBps}, slippageBps=${sim.estimatedSlippageBps}, estNotional=$${sim.estimatedNotionalUsd})`,
  );

  // 4. Duplicate alert rejected with 409
  const dupRes = await postWebhook(
    { action: "market", symbol: "BTC", side: "buy", size: "0.001", leverage: 3, alertId: "smoke-btc-1" },
    { "X-Webhook-Secret": SECRET },
  );
  assert.equal(dupRes.status, 409);
  assert.equal(dupRes.json.duplicate, true);
  console.log(`[4/8] Duplicate alert rejected with 409 (dedupeKey=${dupRes.json.dedupeKey})`);

  // 5. Dry-run limit sell ETH
  const limitRes = await postWebhook(
    { action: "limit", symbol: "ETH", side: "sell", size: "0.05", price: "2000", postOnly: true },
    { "X-Webhook-Secret": SECRET },
  );
  assert.equal(limitRes.status, 200);
  assert.equal(limitRes.json.result.symbol, "ETH");
  assert.equal(limitRes.json.result.estimatedNotionalUsd, 100);
  console.log(`[5/8] Limit dry-run ETH ok (estNotional=$${limitRes.json.result.estimatedNotionalUsd})`);

  // 6. ALLOWED_COINS guardrail enforcement
  const coinRes = await postWebhook(
    { action: "market", symbol: "SOL", side: "buy", size: "1" },
    { "X-Webhook-Secret": SECRET },
  );
  assert.equal(coinRes.status, 422);
  assert.equal(coinRes.json.code, "COIN_NOT_ALLOWED");
  console.log(`[6/8] ALLOWED_COINS guardrail enforced (${coinRes.json.error})`);

  // 7. MAX_NOTIONAL_USD guardrail enforcement
  const capRes = await postWebhook(
    { action: "market", symbol: "BTC", side: "buy", size: "10" },
    { "X-Webhook-Secret": SECRET },
  );
  assert.equal(capRes.status, 422, "Order exceeding MAX_NOTIONAL_USD should be rejected with 422");
  assert.equal(capRes.json.code, "MAX_NOTIONAL_EXCEEDED");
  console.log(`[7/8] MAX_NOTIONAL_USD guardrail enforced (${capRes.json.error})`);

  // 8. Metrics endpoint check
  const metricsRes = await fetch(`${baseUrl}/metrics`);
  const metrics = await metricsRes.json();
  assert.equal(metricsRes.status, 200);
  assert.equal(metrics.counts.executed, 2);
  assert.equal(metrics.counts.duplicateRejected, 1);
  assert.equal(metrics.counts.guardrailRejected, 2);
  console.log(`[8/8] /metrics ok (received=${metrics.counts.received}, executed=${metrics.counts.executed}, deduped=${metrics.counts.duplicateRejected}, guardrailBlocked=${metrics.counts.guardrailRejected})`);

  console.log("All 8 live mainnet smoke checks passed.");
} finally {
  await new Promise((resolve) => server.close(resolve));
}
