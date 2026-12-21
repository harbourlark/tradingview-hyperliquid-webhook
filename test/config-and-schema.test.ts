import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { parseWebhookPayload } from "../src/schema.js";

describe("loadConfig", () => {
  it("loads safe defaults and parses v1.1.0 options", () => {
    const cfg = loadConfig({
      WEBHOOK_SECRET: "super-secret-value",
      ALLOWED_COINS: " btc , eth, sol ",
      MAX_ORDER_USD: "750",
      DEDUPE_WINDOW_MS: "45000",
      ALERT_LOG_PATH: "/tmp/alerts.jsonl",
    });

    assert.equal(cfg.dryRun, true);
    assert.equal(cfg.testnet, true);
    assert.deepEqual(cfg.allowedCoins, ["BTC", "ETH", "SOL"]);
    assert.equal(cfg.maxNotionalUsd, 750);
    assert.equal(cfg.dedupeWindowMs, 45_000);
    assert.equal(cfg.alertLogPath, "/tmp/alerts.jsonl");
  });

  it("falls back to MAX_NOTIONAL_USD when MAX_ORDER_USD is not set", () => {
    const cfg = loadConfig({
      WEBHOOK_SECRET: "super-secret-value",
      MAX_NOTIONAL_USD: "300",
    });
    assert.equal(cfg.maxNotionalUsd, 300);
    assert.equal(cfg.dedupeWindowMs, 60_000);
    assert.deepEqual(cfg.allowedCoins, []);
  });

  it("rejects missing WEBHOOK_SECRET and missing private key in live mode", () => {
    assert.throws(() => loadConfig({}), /WEBHOOK_SECRET is required/);
    assert.throws(
      () => loadConfig({ WEBHOOK_SECRET: "abc", DRY_RUN: "false" }),
      /HYPERLIQUID_PRIVATE_KEY is required/,
    );
  });
});

describe("parseWebhookPayload", () => {
  it("parses market order with alertId and long/short side aliases", () => {
    const payload = parseWebhookPayload({
      action: "market",
      symbol: "eth",
      side: "long",
      size: "0.25",
      alertId: "tv-bar-12345",
      leverage: 5,
      marginMode: "isolated",
    });

    assert.equal(payload.action, "market");
    assert.equal(payload.symbol, "ETH");
    assert.equal(payload.side, "buy");
    assert.equal(payload.size, "0.25");
    assert.equal(payload.alertId, "tv-bar-12345");
    assert.equal(payload.leverage, 5);
    assert.equal(payload.marginMode, "isolated");
  });

  it("rejects empty alertId and invalid actions", () => {
    assert.throws(
      () => parseWebhookPayload({ action: "market", symbol: "BTC", side: "buy", size: "0.01", alertId: "   " }),
      /alertId/,
    );
    assert.throws(
      () => parseWebhookPayload({ action: "unknown", symbol: "BTC" }),
      /Field "action"/,
    );
  });
});
