import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type {
  AccountDexRequest,
  ExchangeResponse,
  OrderResponseData,
  OrderStatus,
  ResolvedAsset,
  SubmitOrderRequest,
} from "@siebly/hyperliquid-api";
import { loadConfig } from "../src/config.js";
import {
  HyperliquidWebhookExecutor,
  type ExecutionResult,
  type HyperliquidRestClientLike,
} from "../src/executor.js";
import { createWebhookServer } from "../src/server.js";

const SECRET = "protective-exits-test-secret";
const CLOID = "0x00000000000000000000000000000001";

async function setup(t: TestContext, dryRun = false) {
  const submitted: SubmitOrderRequest[] = [];
  const accountRequests: AccountDexRequest[] = [];
  let leverageUpdates = 0;
  let ordinaryOrders = 0;
  let override: OrderStatus[] | undefined;

  const assets: ResolvedAsset[] = [
    { canonicalName: "BTC", assetId: 0, kind: "perp", szDecimals: 5 },
    { canonicalName: "ETH", assetId: 1, kind: "perp", szDecimals: 4 },
    { canonicalName: "xyz:AAPL", assetId: 110000, kind: "hip3", szDecimals: 2 },
    { canonicalName: "kPEPE", assetId: 3, kind: "perp", szDecimals: 0 },
  ];
  const mids: Record<string, string> = { BTC: "100000", ETH: "3000", "xyz:AAPL": "200", kPEPE: "0.012345" };

  const unexpected = async (): Promise<never> => {
    ordinaryOrders += 1;
    throw new Error("Unexpected separate order call.");
  };
  const margin = { accountValue: "1000", totalMarginUsed: "0", totalNtlPos: "0", totalRawUsd: "1000" };
  const position = (coin: string, szi: string) => ({
    type: "oneWay" as const,
    position: {
      coin,
      szi,
      cumFunding: { allTime: "0", sinceChange: "0", sinceOpen: "0" },
      entryPx: "3000",
      leverage: { type: "cross" as const, value: 2 },
      liquidationPx: null,
        maxLeverage: 20,
      marginUsed: "0",
      positionValue: "0",
      returnOnEquity: "0",
      unrealizedPnl: "0",
    },
  });

  const client: HyperliquidRestClientLike = {
    async getAllMids(params) {
      return params?.dex === "xyz" ? { "xyz:AAPL": "200" } : mids;
    },
    async resolveAsset(symbol) {
      const asset = assets.find((a) => a.canonicalName.toUpperCase() === symbol.toUpperCase());
      if (!asset) throw new RangeError("Unknown symbol");
      return asset;
    },
    async getOrderBook({ coin }) {
      const mid = Number(mids[coin]);
      return {
        coin,
        time: 1,
        levels: [
          [{ px: String(mid - mid * 0.0001), sz: "100000", n: 1 }],
          [{ px: String(mid + mid * 0.0001), sz: "100000", n: 1 }],
        ],
      };
    },
    async getPerpAccountSummary(params = {}) {
      accountRequests.push(params);
      return {
        assetPositions: params.dex === "xyz" ? [position("xyz:AAPL", "-2")] : [position("ETH", "0.2")],
        crossMaintenanceMarginUsed: "0",
        crossMarginSummary: margin,
        marginSummary: margin,
        time: 1,
        withdrawable: "1000",
      };
    },
    async updateLeverage() {
      leverageUpdates += 1;
      return { status: "ok", response: { type: "default" } };
    },
    async submitOrder(req) {
      submitted.push(req);
      const response: ExchangeResponse<OrderResponseData> = {
        status: "ok",
        response: {
          type: "order",
          data: {
            statuses:
              override ??
              req.orders.map((order, i): OrderStatus =>
                i === 0 && req.grouping === "normalTpsl" && "limit" in order.t && order.t.limit.tif === "Ioc"
                  ? { filled: { avgPx: order.p, oid: 1, totalSz: order.s } }
                  : { resting: { oid: i + 1 } },
              ),
          },
        },
      };
      return response;
    },
    submitMarketOrder: unexpected,
    submitLimitOrder: unexpected,
    submitMarketClose: unexpected,
    cancelOrdersByClientOrderId: unexpected,
  };

  const config = loadConfig({
    WEBHOOK_SECRET: SECRET,
    DRY_RUN: String(dryRun),
    HYPERLIQUID_PRIVATE_KEY: dryRun ? "" : "test-only-key",
    HYPERLIQUID_ACCOUNT_ADDRESS: "0x0000000000000000000000000000000000000001",
    MAX_ORDER_USD: "500",
  });
  // The webhook server writes structured runtime logs; keep test output readable.
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});

  const server = createWebhookServer(config, { executor: new HyperliquidWebhookExecutor(config, client) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert(addr && typeof addr === "object");

  return {
    submitted,
    accountRequests,
    counts: () => ({ leverageUpdates, ordinaryOrders }),
    respond(statuses: OrderStatus[]) {
      override = statuses;
    },
    async post(body: Record<string, unknown>) {
      const res = await fetch(`http://127.0.0.1:${addr.port}/webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webhook-Secret": SECRET },
        body: JSON.stringify(body),
      });
      const json = (await res.json()) as {
        result: ExecutionResult;
        code?: string;
        error?: string;
      };
      return { status: res.status, ...json };
    },
  };
}

test("market entry sends take-profit and stop-loss in one normalTpsl request", async (t) => {
  const h = await setup(t);
  const res = await h.post({
    action: "market",
    symbol: "BTC",
    side: "buy",
    size: "0.002009",
    takeProfitPercent: 3,
    stopLossPercent: "1.5",
    clientOrderId: CLOID,
  });
  assert.equal(res.status, 200, res.error);
  assert.equal(h.submitted.length, 1);
  const req = h.submitted[0]!;
  assert.equal(req.grouping, "normalTpsl");
  assert.equal(req.orders.length, 3);
  assert.deepEqual(req.orders[0], {
    a: 0, b: true, c: CLOID, p: "101000", r: false, s: "0.002", t: { limit: { tif: "Ioc" } },
  });
  const [tp, sl] = req.orders.slice(1);
  assert(tp && sl);
  assert.deepEqual(tp.t, { trigger: { isMarket: true, tpsl: "tp", triggerPx: "103000" } });
  assert.deepEqual(sl.t, { trigger: { isMarket: true, tpsl: "sl", triggerPx: "98500" } });
  assert.equal(tp.p, "92700");
  assert.equal(sl.p, "88650");
  for (const exit of [tp, sl]) {
    assert.equal(exit.b, false);
    assert.equal(exit.r, true);
    assert.equal(exit.s, "0.002");
    assert.match(exit.c ?? "", /^0x[0-9a-f]{32}$/);
  }
  assert.equal(new Set([CLOID, tp.c, sl.c]).size, 3);
  assert.deepEqual(h.counts(), { leverageUpdates: 0, ordinaryOrders: 0 });

  const repeated = await h.post({
    action: "market", symbol: "BTC", side: "buy", size: "0.002",
    stopLoss: "98000", takeProfit: "104000", clientOrderId: CLOID, alertId: "second",
  });
  assert.equal(repeated.status, 200, repeated.error);
  assert.equal(h.submitted[1]?.orders[1]?.c, tp.c);
});

test("HIP-3 post-only short limit entry attaches opposite buy exits", async (t) => {
  const h = await setup(t);
  const res = await h.post({
    action: "limit", symbol: "xyz:aapl", side: "short", size: "1", price: "210",
    postOnly: true, takeProfit: "190", stopLoss: "220",
  });
  assert.equal(res.status, 200, res.error);
  const [entry, tp, sl] = h.submitted[0]!.orders;
  assert.deepEqual(entry, {
    a: 110000, b: false, p: "210", r: false, s: "1", t: { limit: { tif: "Alo" } },
  });
  assert.equal(tp?.b, true);
  assert.equal(tp?.p, "209");
  assert.equal(sl?.b, true);
  assert.equal(sl?.p, "242");
  assert.deepEqual(sl?.t, { trigger: { isMarket: true, tpsl: "sl", triggerPx: "220" } });
});

test("dry-run previews bracket and position exits without submitting orders", async (t) => {
  const h = await setup(t, true);
  const single = await h.post({
    action: "market", symbol: "kPEPE", side: "sell", size: "1000", stopLossPercent: 2, leverage: 3,
  });
  assert.equal(single.status, 200, single.error);
  assert.equal(single.result.dryRun, true);
  assert.deepEqual(
    single.result.protectiveExits?.exits.map(({ type, side, triggerPrice }) => ({ type, side, triggerPrice })),
    [{ type: "stopLoss", side: "buy", triggerPrice: "0.012592" }],
  );

  const protect = await h.post({ action: "protect", symbol: "ETH", takeProfitPercent: 2, stopLossPercent: 1 });
  assert.equal(protect.status, 200, protect.error);
  assert.equal(protect.result.protectiveExits?.size, "0.2");
  assert.equal(h.submitted.length, 0);
  assert.deepEqual(h.counts(), { leverageUpdates: 0, ordinaryOrders: 0 });
});

test("protect infers direction and size of an existing HIP-3 position", async (t) => {
  const h = await setup(t);
  const res = await h.post({ action: "protect", symbol: "xyz:AAPL", takeProfit: "180", stopLoss: "210" });
  assert.equal(res.status, 200, res.error);
  assert.deepEqual(h.accountRequests[0], {
    dex: "xyz", user: "0x0000000000000000000000000000000000000001",
  });
  assert.equal(h.submitted[0]?.grouping, "na");
  assert.deepEqual(
    h.submitted[0]?.orders.map(({ a, b, r, s }) => ({ a, b, r, s })),
    [
      { a: 110000, b: true, r: true, s: "2" },
      { a: 110000, b: true, r: true, s: "2" },
    ],
  );

  const partial = await h.post({ action: "protect", symbol: "ETH", size: "0.1", stopLoss: "2900" });
  assert.equal(partial.status, 200, partial.error);
  assert.equal(h.submitted[1]?.orders.length, 1);
  assert.equal(h.submitted[1]?.orders[0]?.b, false);
  assert.equal(h.submitted[1]?.orders[0]?.s, "0.1");

  for (const body of [
    { action: "protect", symbol: "BTC", stopLoss: "90000" },
    { action: "protect", symbol: "ETH", size: "1", stopLoss: "2900" },
    { action: "protect", symbol: "ETH" },
    { action: "protect", symbol: "ETH", side: "sell", stopLoss: "2900" },
  ]) {
    assert.equal((await h.post(body)).status, 400);
  }
  assert.equal(h.submitted.length, 2);
});

test("invalid protective exits fail before leverage changes or order submission", async (t) => {
  const h = await setup(t);
  const base = { action: "limit", symbol: "ETH", side: "buy", size: "0.1", price: "3000", leverage: 3 };
  const invalid = [
    { stopLoss: "3100" },
    { takeProfit: "2900" },
    { takeProfit: "3010", takeProfitPercent: 1 },
    { stopLoss: "2900.123" },
    { stopLoss: null },
    { stopLossPercent: 100 },
    { stopLossPercent: 0 },
    { stopLossPercent: 0.0000001 },
    { stopLoss: "2900", reduceOnly: true },
    { stopLoss: "2900", size: "0.10001" },
    { stopLoss: "2900", price: "3000.123" },
    { side: "short", takeProfitPercent: 120 },
  ];
  for (const extra of invalid) {
    const res = await h.post({ ...base, ...extra });
    assert.equal(res.status, 400, JSON.stringify({ extra, error: res.error }));
  }
  assert.equal((await h.post({ action: "close", symbol: "ETH", stopLoss: "2900" })).status, 400);
  assert.equal((await h.post({ ...base, size: "1", stopLoss: "2900" })).status, 422);
  assert.equal(h.submitted.length, 0);
  assert.deepEqual(h.counts(), { leverageUpdates: 0, ordinaryOrders: 0 });
});

test("entry rejection releases the alert, while a partial bracket failure blocks retries", async (t) => {
  const h = await setup(t);
  const body = { action: "market", symbol: "ETH", side: "buy", size: "0.1", stopLossPercent: 2, alertId: "a1" };

  h.respond([{ error: "Insufficient margin" }]);
  const rejected = await h.post(body);
  assert.equal(rejected.status, 422);
  assert.equal(rejected.code, "EXCHANGE_REJECTED");

  h.respond([
    { filled: { avgPx: "3000", oid: 1, totalSz: "0.1" } },
    { error: "Invalid trigger price" },
  ]);
  const partial = await h.post(body);
  assert.equal(partial.status, 422);
  assert.equal(partial.code, "PARTIAL_BRACKET");
  assert.equal((await h.post(body)).status, 409);
  assert.equal(h.submitted.length, 2);

  h.respond([
    { filled: { avgPx: "3000", oid: 2, totalSz: "0.05" } },
    { resting: { oid: 3 } },
  ]);
  const warned = await h.post({ ...body, alertId: "a2" });
  assert.equal(warned.status, 200, warned.error);
  assert.match(warned.result.warnings?.[0] ?? "", /partially filled/);
});
