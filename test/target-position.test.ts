import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  HyperliquidApiError,
  type CancelOrdersRequest,
  type ExchangeResponse,
  type FrontendOpenOrder,
  type OrderResponseData,
  type PerpAccountSummaryResponse,
  type ResolvedAsset,
  type SubmitMarketOrderRequest,
  type SubmitOrderRequest,
} from "@siebly/hyperliquid-api";
import { loadConfig } from "../src/config.js";
import {
  HyperliquidWebhookExecutor,
  PartialPositionError,
  type HyperliquidRestClientLike,
} from "../src/executor.js";
import { parseWebhookPayload } from "../src/schema.js";
import { createWebhookServer } from "../src/server.js";

function setup(initial = "0", dryRun = false, symbol = "ETH") {
  const assets: ResolvedAsset[] = [
    { canonicalName: "ETH", assetId: 1, kind: "perp", szDecimals: 4 },
    { canonicalName: "xyz:AAPL", assetId: 110000, kind: "hip3", szDecimals: 2 },
  ];
  const state = {
    size: initial,
    calls: [] as string[],
    orders: [] as SubmitMarketOrderRequest[],
    protections: [] as SubmitOrderRequest[],
    accounts: [] as unknown[],
    partial: undefined as string | undefined,
    rejectAt: 0,
    networkFail: false,
    cancelFail: false,
    open: [] as FrontendOpenOrder[],
  };
  const margin = { accountValue: "1000", totalMarginUsed: "0", totalNtlPos: "0", totalRawUsd: "1000" };
  const unused = async (): Promise<never> => { throw new Error("Unexpected SDK call"); };
  const client: HyperliquidRestClientLike = {
    async resolveAsset(name) {
      const asset = assets.find((a) => a.canonicalName.toUpperCase() === name.toUpperCase());
      if (!asset) throw new RangeError("Unknown symbol");
      return asset;
    },
    async getAllMids(params) {
      const mids: Record<string, string> = params?.dex === "xyz" ? { "xyz:AAPL": "3000" } : { ETH: "3000" };
      return mids;
    },
    async getPerpAccountSummary(params) {
      state.accounts.push(params);
      const assetPositions: PerpAccountSummaryResponse["assetPositions"] = Number(state.size) === 0 ? [] : [{
        type: "oneWay",
        position: {
          coin: symbol,
          szi: state.size,
          cumFunding: { allTime: "0", sinceChange: "0", sinceOpen: "0" },
          entryPx: "3000",
          leverage: { type: "cross", value: 2 },
          liquidationPx: null,
          maxLeverage: 20,
          marginUsed: "0",
          positionValue: "0",
          returnOnEquity: "0",
          unrealizedPnl: "0",
        },
      }];
      return {
        assetPositions,
        crossMaintenanceMarginUsed: "0",
        crossMarginSummary: margin,
        marginSummary: margin,
        time: 1,
        withdrawable: "1000",
      };
    },
    async getOrderBook({ coin }) {
      return {
        coin,
        time: 1,
        levels: [
          [{ px: "2999", sz: "100", n: 1 }],
          [{ px: "3001", sz: "100", n: 1 }],
        ],
      };
    },
    async updateLeverage() {
      state.calls.push("leverage");
      return { status: "ok", response: { type: "default" } };
    },
    async getFrontendOpenOrders(params) {
      state.accounts.push(params);
      return state.open;
    },
    async cancelOrders(req: CancelOrdersRequest) {
      state.calls.push(`cancel:${req.cancels.map((c) => c.o).join(",")}`);
      return {
        status: "ok",
        response: {
          type: "cancel",
          data: {
            statuses: req.cancels.map(() => state.cancelFail ? { error: "Order already filled" } : "success" as const),
          },
        },
      };
    },
    async submitMarketOrder(req): Promise<ExchangeResponse<OrderResponseData>> {
      state.calls.push("order");
      state.orders.push(req);
      if (state.networkFail) throw new Error("Connection lost");
      if (state.rejectAt === state.orders.length) {
        return { status: "ok", response: { type: "order", data: { statuses: [{ error: "Insufficient margin" }] } } };
      }
      const filled = state.partial ?? req.size;
      state.size = String(Number((Number(state.size) + (req.side === "buy" ? 1 : -1) * Number(filled)).toFixed(6)));
      return {
        status: "ok",
        response: { type: "order", data: { statuses: [{ filled: { avgPx: "3000", oid: state.orders.length, totalSz: filled } }] } },
      };
    },
    async submitOrder(req) {
      state.calls.push("protection");
      state.protections.push(req);
      return {
        status: "ok",
        response: { type: "order", data: { statuses: req.orders.map((_, i) => ({ resting: { oid: 100 + i } })) } },
      };
    },
    submitLimitOrder: unused,
    submitMarketClose: unused,
    cancelOrdersByClientOrderId: unused,
  };
  const address = "0x0000000000000000000000000000000000000001";
  const config = loadConfig({
    WEBHOOK_SECRET: "position-test-secret",
    DRY_RUN: String(dryRun),
    HYPERLIQUID_PRIVATE_KEY: dryRun ? "" : "test-only-key",
    HYPERLIQUID_ACCOUNT_ADDRESS: address,
    MAX_ORDER_USD: "500",
  });
  const executor = new HyperliquidWebhookExecutor(config, client);
  const run = (fields: Record<string, unknown>) =>
    executor.execute(parseWebhookPayload({ action: "set_position", symbol, ...fields }));
  return { state, client, executor, config, run, address };
}

async function http(t: TestContext, fixture: ReturnType<typeof setup>) {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});
  const server = createWebhookServer(fixture.config, { executor: fixture.executor });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert(address && typeof address === "object");
  return async (fields: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Secret": fixture.config.webhookSecret },
      body: JSON.stringify({ action: "set_position", symbol: "ETH", ...fields }),
    });
    return { status: response.status, body: await response.json() as any };
  };
}

function openOrder(oid: number, coin: string): FrontendOpenOrder {
  return {
    oid,
    coin,
    isPositionTpsl: false,
    isTrigger: false,
    limitPx: "3000",
    orderType: "Limit",
    origSz: "0.01",
    reduceOnly: false,
    side: "B",
    sz: "0.01",
    tif: "Gtc",
    timestamp: 1,
    triggerCondition: "",
    triggerPx: "0",
  };
}

test("set_position converts signed targets and validates conflicting input", () => {
  assert.equal((parseWebhookPayload({ action: "set_position", symbol: "ETH", targetSize: "-1e-4" }) as any).targetSize, "-0.0001");
  for (const fields of [
    {},
    { targetSize: 1, targetNotionalUsd: 100 },
    { targetSize: "" },
    { targetSize: null },
    { targetSize: "0x10" },
    { targetSize: Infinity },
    { targetSize: 1, side: "buy" },
    { targetSize: 1, size: "1" },
    { targetSize: 0, stopLossPercent: 2 },
    { targetSize: 1, tolerancePercent: 100 },
    { targetSize: 1, leverage: 1.5 },
    { targetSize: 1, marginMode: "isolated" },
  ]) {
    assert.throws(() => parseWebhookPayload({ action: "set_position", symbol: "ETH", ...fields }));
  }
  assert.throws(() => parseWebhookPayload({ action: "close", symbol: "ETH", targetSize: 0 }));
});

test("target positions open, increase, reduce and close using only the difference", async () => {
  const f = setup();
  await f.run({ targetNotionalUsd: "150", leverage: 2 });
  assert.equal(f.state.size, "0.05");
  await f.run({ targetEquityPercent: "30", takeProfitPercent: 3, stopLossPercent: 2 });
  assert.equal(f.state.size, "0.1");
  assert.equal(f.state.orders[1]?.size, "0.05");
  assert.equal(f.state.protections[0]?.orders[0]?.s, "0.1");

  const unchanged = await f.run({ targetNotionalUsd: 306, tolerancePercent: 5, stopLossPercent: 2 });
  assert.equal(unchanged.position?.status, "within_tolerance");
  assert.equal(f.state.orders.length, 2);
  assert.equal(f.state.protections.length, 1);
  assert.equal(unchanged.warnings?.length, 1);

  await f.run({ targetSize: "0.02" });
  assert.equal(f.state.orders[2]?.reduceOnly, true);
  assert.equal(f.state.orders[2]?.size, "0.08");
  await f.run({ targetSize: 0, tolerancePercent: 50 });
  assert.equal(f.state.size, "0");
  assert.equal(f.state.orders[3]?.reduceOnly, true);
  const flat = await f.run({ targetSize: "0" });
  assert.equal(flat.position?.status, "unchanged");
  assert.equal(f.state.orders.length, 4);
});

test("HIP-3 reversals close before opening and replace orders in that market", async () => {
  const f = setup("0.05", false, "xyz:AAPL");
  const parent = openOrder(1, "xyz:AAPL");
  parent.children = [openOrder(2, "xyz:AAPL")];
  f.state.open = [parent, openOrder(3, "xyz:TSLA")];
  const result = await f.run({
    targetSize: "-0.03",
    cancelOpenOrders: true,
    stopLossPercent: 2,
    clientOrderId: "0x00000000000000000000000000000001",
  });
  assert.deepEqual(f.state.accounts[0], { dex: "xyz", user: f.address });
  assert.deepEqual(f.state.calls, ["cancel:1,2", "order", "order", "protection"]);
  assert.deepEqual(f.state.orders.map((o) => [o.side, o.size, o.reduceOnly]), [
    ["sell", "0.05", true],
    ["sell", "0.03", false],
  ]);
  assert.notEqual(f.state.orders[0]?.clientOrderId, f.state.orders[1]?.clientOrderId);
  assert.equal(result.position?.resultingSize, "-0.03");
  assert.equal(f.state.protections[0]?.orders[0]?.b, true);
});

test("validation and dry runs prevent writes when limits or protective prices fail", async () => {
  const f = setup("0.1");
  await assert.rejects(f.run({ targetSize: "-0.1", cancelOpenOrders: true }), { code: "MAX_NOTIONAL_EXCEEDED" });
  await assert.rejects(f.run({ targetSize: "0.12", stopLoss: "3100", cancelOpenOrders: true }), { statusCode: 400 });
  await assert.rejects(f.run({ targetSize: "0.00001" }), { statusCode: 400 });
  assert.deepEqual(f.state.calls, []);

  const large = setup("1");
  await large.run({ targetSize: 0 });
  assert.equal(large.state.size, "0");

  const dry = setup("-0.05", true);
  dry.state.open = [openOrder(7, "ETH")];
  const preview = await dry.run({ targetSize: "0.025", cancelOpenOrders: true, takeProfitPercent: 2 });
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.position?.cancelOrderIds, [7]);
  assert.equal(preview.position?.orders.length, 2);
  assert.equal(preview.orderBookSimulation?.filledSize, 0.075);
  assert.deepEqual(dry.state.calls, []);
});

test("concurrent live alerts read the position after earlier alerts finish", async () => {
  const f = setup();
  const results = await Promise.all([
    f.run({ targetSize: "0.05" }),
    f.run({ targetSize: "0.05" }),
    f.run({ targetSize: "0.08" }),
  ]);
  assert.equal(f.state.orders.length, 2);
  assert.equal(results[1]?.position?.status, "unchanged");
  assert.equal(f.state.size, "0.08");
});

test("HTTP responses preserve partial results and deduplicate uncertain executions", async (t) => {
  const partial = setup();
  partial.state.partial = "0.02";
  const send = await http(t, partial);
  const first = await send({ targetSize: "0.05", alertId: "partial", stopLossPercent: 2 });
  assert.equal(first.status, 422);
  assert.equal(first.body.code, "PARTIAL_POSITION");
  assert.equal(first.body.position.resultingSize, "0.02");
  assert.equal(partial.state.protections[0]?.orders[0]?.s, "0.02");
  assert.equal((await send({ targetSize: "0.05", alertId: "partial" })).status, 409);

});

test("reversal stops when closing is incomplete and initial rejections can be retried", async (t) => {
  const f = setup("0.05");
  f.state.partial = "0.01";
  await assert.rejects(f.run({ targetSize: "-0.05", stopLossPercent: 2 }), PartialPositionError);
  assert.equal(f.state.orders.length, 1);
  assert.equal(f.state.protections.length, 0);

  const retry = setup();
  retry.state.rejectAt = 1;
  const send = await http(t, retry);
  const rejected = await send({ targetSize: "0.05", alertId: "retry" });
  assert.equal(rejected.status, 422);
  assert.equal(rejected.body.code, "EXCHANGE_REJECTED");
  assert.equal((await send({ targetSize: "0.05", alertId: "retry" })).status, 200);

  retry.state.networkFail = true;
  const unknown = await send({ targetSize: "0.06", alertId: "network" });
  assert.equal(unknown.status, 422);
  assert.equal(unknown.body.code, "PARTIAL_POSITION");
  assert.equal((await send({ targetSize: "0.06", alertId: "network" })).status, 409);

  const cancelled = setup("0.05");
  cancelled.state.open = [openOrder(4, "ETH")];
  cancelled.state.cancelFail = true;
  await assert.rejects(cancelled.run({ targetSize: 0, cancelOpenOrders: true }), { name: "ExchangeRejectionError" });
  assert.equal(cancelled.state.orders.length, 0);

  const thrown = setup();
  thrown.client.submitMarketOrder = async () => {
    throw new HyperliquidApiError("Rejected", { response: { status: "err", response: "Rejected" } });
  };
  await assert.rejects(thrown.run({ targetSize: "0.05" }), { name: "ExchangeRejectionError" });
});
