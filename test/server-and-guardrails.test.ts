import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { OrderBookResponse } from "@siebly/hyperliquid-api";
import { loadConfig } from "../src/config.js";
import { HyperliquidWebhookExecutor, type HyperliquidRestClientLike } from "../src/executor.js";
import { createWebhookServer } from "../src/server.js";

const SECRET = "unit-test-webhook-secret";

function createMockClient(): HyperliquidRestClientLike {
  const books: Record<string, OrderBookResponse> = {
    BTC: {
      coin: "BTC",
      time: 1_700_000_000_000,
      levels: [
        [
          { px: "99990", sz: "0.5", n: 4 },
          { px: "99980", sz: "1.0", n: 5 },
        ],
        [
          { px: "100010", sz: "0.5", n: 4 },
          { px: "100020", sz: "1.0", n: 5 },
        ],
      ],
    },
    ETH: {
      coin: "ETH",
      time: 1_700_000_000_000,
      levels: [
        [{ px: "2999", sz: "5", n: 3 }],
        [{ px: "3001", sz: "5", n: 3 }],
      ],
    },
  };

  return {
    async getAllMids() {
      return { BTC: "100000", ETH: "3000", SOL: "150" };
    },
    async resolveAsset(symbol: string) {
      const upper = symbol.toUpperCase();
      const map: Record<string, number> = { BTC: 0, ETH: 1, SOL: 2 };
      const assetId = map[upper];
      if (assetId === undefined) throw new Error(`Unknown symbol: ${symbol}`);
      return {
        canonicalName: upper,
        assetId,
        szDecimals: 4,
        maxLeverage: 20,
        kind: "perp",
      } as unknown as Awaited<ReturnType<HyperliquidRestClientLike["resolveAsset"]>>;
    },
    async getOrderBook({ coin }) {
      return books[coin] ?? null;
    },
    async updateLeverage() {
      return { status: "ok" } as Awaited<ReturnType<HyperliquidRestClientLike["updateLeverage"]>>;
    },
    async submitMarketOrder() {
      return { status: "ok" } as Awaited<ReturnType<HyperliquidRestClientLike["submitMarketOrder"]>>;
    },
    async submitLimitOrder() {
      return { status: "ok" } as Awaited<ReturnType<HyperliquidRestClientLike["submitLimitOrder"]>>;
    },
    async submitMarketClose() {
      return { status: "ok" } as Awaited<ReturnType<HyperliquidRestClientLike["submitMarketClose"]>>;
    },
    async cancelOrdersByClientOrderId() {
      return { status: "ok" } as Awaited<ReturnType<HyperliquidRestClientLike["cancelOrdersByClientOrderId"]>>;
    },
  };
}

describe("createWebhookServer v1.1.0", () => {
  let tempDir = "";
  let alertLogPath = "";
  let baseUrl = "";
  let closeServer: () => Promise<void>;

  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hl-tv-webhook-test-"));
    alertLogPath = join(tempDir, "alerts.jsonl");

    const config = loadConfig({
      HOST: "127.0.0.1",
      PORT: "0",
      WEBHOOK_SECRET: SECRET,
      DRY_RUN: "true",
      HYPERLIQUID_TESTNET: "false",
      ALLOWED_COINS: "BTC,ETH",
      MAX_ORDER_USD: "500",
      DEDUPE_WINDOW_MS: "60000",
      ALERT_LOG_PATH: alertLogPath,
    });

    const executor = new HyperliquidWebhookExecutor(config, createMockClient());
    const server = createWebhookServer(config, { executor });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  after(async () => {
    await closeServer();
    await rm(tempDir, { recursive: true, force: true });
  });

  async function post(body: Record<string, unknown>, secret = SECRET) {
    const res = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Secret": secret,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  it("returns L2 order book dry-run simulation and blocks duplicate alerts with 409", async () => {
    const first = await post({
      action: "market",
      symbol: "BTC",
      side: "buy",
      size: "0.002",
      alertId: "tv-btc-long-1",
    });

    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);
    const result = first.json.result as Record<string, unknown>;
    const sim = result.orderBookSimulation as Record<string, unknown>;
    assert.equal(sim.bestBid, 99990);
    assert.equal(sim.bestAsk, 100010);
    assert.equal(sim.vwapFillPrice, 100010);
    assert.equal(sim.estimatedNotionalUsd, 200.02);

    const dup = await post({
      action: "market",
      symbol: "BTC",
      side: "buy",
      size: "0.002",
      alertId: "tv-btc-long-1",
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.duplicate, true);
  });

  it("enforces ALLOWED_COINS and MAX_ORDER_USD guardrails with 422", async () => {
    const blockedCoin = await post({
      action: "market",
      symbol: "SOL",
      side: "buy",
      size: "1",
    });
    assert.equal(blockedCoin.status, 422);
    assert.equal(blockedCoin.json.code, "COIN_NOT_ALLOWED");

    const overCap = await post({
      action: "market",
      symbol: "BTC",
      side: "buy",
      size: "0.02",
    });
    assert.equal(overCap.status, 422);
    assert.equal(overCap.json.code, "MAX_NOTIONAL_EXCEEDED");

    const reduceOnlyAllowed = await post({
      action: "market",
      symbol: "BTC",
      side: "sell",
      size: "0.02",
      reduceOnly: true,
    });
    assert.equal(reduceOnlyAllowed.status, 200);
  });

  it("exposes /health, /metrics, and writes structured JSONL alert logs", async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(health.version, "1.1.0");
    assert.equal(health.marketsCount, 3);

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    assert.equal(metricsRes.status, 200);
    const metrics = (await metricsRes.json()) as { counts: Record<string, number>; allowedCoins: string[] };
    assert.deepEqual(metrics.allowedCoins, ["BTC", "ETH"]);
    assert.equal(metrics.counts.executed, 2);
    assert.equal(metrics.counts.duplicateRejected, 1);
    assert.equal(metrics.counts.guardrailRejected, 2);

    const logContent = await readFile(alertLogPath, "utf8");
    const lines = logContent.trim().split("\n").map((line) => JSON.parse(line) as { event: string });
    assert(lines.some((entry) => entry.event === "webhook_executed"));
    assert(lines.some((entry) => entry.event === "webhook_duplicate"));
    assert(lines.some((entry) => entry.event === "webhook_guardrail_rejected"));
  });
});
