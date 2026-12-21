import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { OrderBookResponse } from "@siebly/hyperliquid-api";
import { simulateOrderBookFill } from "../src/book.js";
import { AlertDeduplicator, buildDedupeKey } from "../src/dedupe.js";
import type { WebhookPayload } from "../src/schema.js";

describe("AlertDeduplicator", () => {
  const basePayload: WebhookPayload = {
    action: "market",
    symbol: "BTC",
    side: "buy",
    size: "0.002",
  };

  it("uses alertId when supplied and blocks duplicates within window", () => {
    const deduper = new AlertDeduplicator(60_000);
    const withId: WebhookPayload = { ...basePayload, alertId: "tv-alert-99" };

    const first = deduper.checkAndClaim(withId, 1_000);
    assert.equal(first.allowed, true);
    assert.equal(first.key, "id:tv-alert-99");

    const second = deduper.checkAndClaim(withId, 25_000);
    assert.equal(second.allowed, false);
    if (!second.allowed) {
      assert.equal(second.retryAfterMs, 36_000);
    }

    const afterExpiry = deduper.checkAndClaim(withId, 61_001);
    assert.equal(afterExpiry.allowed, true);
  });

  it("hashes payload deterministically while ignoring the secret field", () => {
    const k1 = buildDedupeKey({ ...basePayload, secret: "secret-a" });
    const k2 = buildDedupeKey({ ...basePayload, secret: "secret-b" });
    assert.equal(k1, k2);
    assert.match(k1, /^hash:[0-9a-f]{24}$/);
  });

  it("allows retry after release and bypasses when window is 0", () => {
    const deduper = new AlertDeduplicator(60_000);
    const first = deduper.checkAndClaim(basePayload, 100);
    assert.equal(first.allowed, true);
    deduper.release(first.key);
    const retry = deduper.checkAndClaim(basePayload, 200);
    assert.equal(retry.allowed, true);

    const disabled = new AlertDeduplicator(0);
    assert.equal(disabled.checkAndClaim(basePayload, 100).allowed, true);
    assert.equal(disabled.checkAndClaim(basePayload, 101).allowed, true);
  });
});

describe("simulateOrderBookFill", () => {
  const sampleBook: OrderBookResponse = {
    coin: "ETH",
    time: 1_700_000_000_000,
    levels: [
      [
        { px: "2999.5", sz: "1.0", n: 2 },
        { px: "2999.0", sz: "2.0", n: 3 },
      ],
      [
        { px: "3000.5", sz: "1.0", n: 2 },
        { px: "3001.5", sz: "2.0", n: 4 },
      ],
    ],
  };

  it("walks opposing asks for a buy order and computes VWAP, spread, and slippage", () => {
    const sim = simulateOrderBookFill(sampleBook, "buy", 2.0);
    assert(sim);
    assert.equal(sim.bestBid, 2999.5);
    assert.equal(sim.bestAsk, 3000.5);
    assert.equal(sim.midPrice, 3000);
    assert.equal(sim.spreadUsd, 1);
    assert.equal(sim.spreadBps, 3.33);
    assert.equal(sim.vwapFillPrice, 3001);
    assert.equal(sim.estimatedSlippageBps, 3.33);
    assert.equal(sim.estimatedNotionalUsd, 6002);
    assert.equal(sim.filledSize, 2);
    assert.equal(sim.unfilledSize, 0);
    assert.equal(sim.levelsConsumed, 2);
    assert.equal(sim.bookDepthComplete, true);
  });

  it("walks opposing bids for a sell order and detects partial depth", () => {
    const sim = simulateOrderBookFill(sampleBook, "sell", 5.0);
    assert(sim);
    assert.equal(sim.filledSize, 3);
    assert.equal(sim.unfilledSize, 2);
    assert.equal(sim.bookDepthComplete, false);
    assert.equal(sim.levelsConsumed, 2);
  });

  it("flags whether a limit price would cross the book", () => {
    const crossingBuy = simulateOrderBookFill(sampleBook, "buy", 0.5, 3001);
    assert(crossingBuy);
    assert.equal(crossingBuy.wouldCrossBook, true);

    const restingBuy = simulateOrderBookFill(sampleBook, "buy", 0.5, 2999);
    assert(restingBuy);
    assert.equal(restingBuy.wouldCrossBook, false);
  });
});
