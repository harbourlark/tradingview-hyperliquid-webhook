import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Server } from "node:http";
import type { FrontendOpenOrder, UserFill, GetUserFillsByTimeRequest } from "@siebly/hyperliquid-api";
import { loadConfig } from "../src/config.js";
import { HyperliquidWebhookExecutor, type HyperliquidRestClientLike } from "../src/executor.js";
import { AlertLogger, historyToCsv, parseAlertHistoryQuery, type AlertHistoryPage } from "../src/logger.js";
import { AlertReconciler, collectRecordedOrders, type ReconciliationClient, type ReconciliationReport } from "../src/reconciliation.js";
import { createWebhookServer } from "../src/server.js";

const ACCOUNT = "0x1111111111111111111111111111111111111111";
const CLOID = "0x22222222222222222222222222222222";
const WEBHOOK = "test-webhook-secret";
const AUDIT = "test-audit-secret";

function order(oid: number, coin: string, time: number, children?: FrontendOpenOrder[]): FrontendOpenOrder {
  return {
    oid, coin, children, isPositionTpsl: false, isTrigger: false,
    limitPx: "100000", origSz: "0.003", reduceOnly: false, side: "B",
    sz: "0", timestamp: time, triggerCondition: "N/A", triggerPx: "0", orderType: "Limit",
  };
}

function fill(oid: number, tid: number, time: number, px: string, sz: string, coin = "BTC"): UserFill {
  return {
    closedPnl: "1.5", coin, crossed: true, dir: "Open Long", fee: "0", feeToken: "USDC",
    hash: "0x" + tid, oid, px, side: "B", startPosition: "0", sz, time, tid,
  };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
}

describe("alert history and Hyperliquid reconciliation", () => {
  let dir = "";
  let file = "";
  let server: Server;
  let url = "";
  let liveId = "";
  let dryId = "";
  let timeoutId = "";
  let tradeTime = 0;
  let readCalls = 0;
  let failReads = false;
  const config = () => loadConfig({
    WEBHOOK_SECRET: WEBHOOK,
    AUDIT_SECRET: AUDIT,
    DRY_RUN: "false",
    HYPERLIQUID_PRIVATE_KEY: "unused-test-key",
    HYPERLIQUID_ACCOUNT_ADDRESS: ACCOUNT,
    ALERT_LOG_PATH: file,
  });

  const reader: ReconciliationClient = {
    async getOrderStatus(params) {
      readCalls++;
      assert.equal(params.user, ACCOUNT);
      if (failReads) throw new Error("Exchange temporarily unavailable");
      if (params.oid === CLOID || params.oid === 103) {
        return { status: "order", order: { order: order(103, "ETH", tradeTime), status: "canceled", statusTimestamp: tradeTime } };
      }
      if (params.oid === 101) {
        return {
          status: "order",
          order: {
            order: order(101, "BTC", tradeTime, [order(102, "BTC", tradeTime)]),
            status: "filled",
            statusTimestamp: tradeTime,
          },
        };
      }
      if (params.oid === 102) {
        return { status: "order", order: { order: order(102, "BTC", tradeTime), status: "canceled", statusTimestamp: tradeTime } };
      }
      return { status: "unknownOid" };
    },
    async getUserFillsByTime(params) {
      readCalls++;
      assert.equal(params.user, ACCOUNT);
      assert.equal(params.aggregateByTime, false);
      return [
        fill(101, 1, tradeTime, "100000", "0.001"),
        fill(101, 2, tradeTime + 1, "100300", "0.002"),
        fill(999, 3, tradeTime + 2, "90000", "1"),
        fill(101, 4, tradeTime + 3, "3000", "1", "ETH"),
      ];
    },
  };

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "alert-history-"));
    file = join(dir, "alerts.jsonl");
    const legacy = { ts: "2026-01-01T00:00:00.000Z", event: "webhook_executed", clientIp: "127.0.0.1", statusCode: 200, action: "market", symbol: "SOL", dryRun: false };
    await writeFile(file, JSON.stringify(legacy) + "\n");
    const cfg = config();
    const unused = async (): Promise<never> => { throw new Error("Unexpected exchange write"); };
    const client: HyperliquidRestClientLike = {
      async getAllMids() { return { BTC: "100000", ETH: "3000" }; },
      async resolveAsset(symbol) {
        return { canonicalName: symbol, assetId: symbol === "BTC" ? 0 : 1, kind: "perp", szDecimals: 5, maxLeverage: 20 } as Awaited<ReturnType<HyperliquidRestClientLike["resolveAsset"]>>;
      },
      async getOrderBook() { return null; },
      updateLeverage: unused,
      async submitMarketOrder(req) {
        tradeTime = Date.now();
        if (req.clientOrderId === CLOID) throw new Error("Connection lost");
        return { status: "ok", response: { type: "order", data: { statuses: [{ filled: { oid: 101, avgPx: "100200", totalSz: "0.003" } }] } } };
      },
      submitLimitOrder: unused,
      submitMarketClose: unused,
      cancelOrdersByClientOrderId: unused,
    };
    server = createWebhookServer(cfg, {
      executor: new HyperliquidWebhookExecutor(cfg, client),
      reconciler: new AlertReconciler(cfg, reader),
    });
    url = await listen(server);
  });

  after(async () => {
    if (server) await close(server);
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const get = (path: string, secret = AUDIT) => fetch(url + path, { headers: { "x-webhook-secret": secret } });
  const post = (body: Record<string, unknown>) => fetch(url + "/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-webhook-secret": WEBHOOK },
    body: JSON.stringify(body),
  });

  it("records order identifiers and requires a separate audit secret", async () => {
    const response = await post({ action: "market", symbol: "BTC", side: "buy", size: "0.003", alertId: "entry-1" });
    assert.equal(response.status, 200, await response.text());
    liveId = response.headers.get("x-alert-record-id") ?? "";
    assert(liveId);

    const duplicate = await post({ action: "market", symbol: "BTC", side: "buy", size: "0.003", alertId: "entry-1" });
    assert.equal(duplicate.status, 409);
    const timeout = await post({ action: "market", symbol: "ETH", side: "buy", size: "0.01", clientOrderId: CLOID });
    assert.equal(timeout.status, 500);

    for (const path of ["/alerts", "/reconciliation", "/alerts/" + liveId + "/reconciliation"]) {
      assert.equal((await fetch(url + path)).status, 401);
      assert.equal((await get(path, WEBHOOK)).status, 401);
    }
    assert.equal((await fetch(url + "/alerts?secret=" + AUDIT)).status, 401);
    assert.equal(readCalls, 0);

    const history = await get("/alerts");
    assert.equal(history.headers.get("cache-control"), "no-store");
    const page = await history.json() as AlertHistoryPage;
    assert.equal(page.total, 4);
    assert.equal(page.source, "file");
    assert.deepEqual(page.entries.find((entry) => entry.id === liveId)?.orders, [{ oid: 101, role: "order" }]);
    timeoutId = page.entries.find((entry) => entry.statusCode === 500)?.id ?? "";
    assert(timeoutId);
    assert(!JSON.stringify(page).includes(WEBHOOK));
    assert(!JSON.stringify(page).includes(AUDIT));
  });

  it("filters, paginates and exports persistent history", async () => {
    const first = await (await get("/alerts?limit=2")).json() as AlertHistoryPage;
    assert.equal(first.entries.length, 2);
    assert.equal(first.nextOffset, 2);
    const second = await (await get("/alerts?limit=2&offset=2")).json() as AlertHistoryPage;
    assert.equal(second.nextOffset, null);
    assert.match(second.entries[1]?.id ?? "", /^legacy-1-/);

    const filtered = await (await get("/alerts?symbol=btc&event=webhook_executed&alertId=entry-1&mode=live&from=2026-12-01&to=2099-01-01")).json() as AlertHistoryPage;
    assert.deepEqual(filtered.entries.map((entry) => entry.id), [liveId]);

    const legacy = await (await get("/alerts?to=2026-01-02")).json() as AlertHistoryPage;
    assert.equal(legacy.total, 1);

    await new AlertLogger(file).log({
      ts: new Date().toISOString(), event: "webhook_invalid_payload", clientIp: "127.0.0.1",
      statusCode: 400, error: '=HYPERLINK("bad")',
    });
    await appendFile(file, "{incomplete\n");
    const csv = await get("/alerts?format=csv&limit=1");
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
    assert.match(await csv.text(), /'=HYPERLINK\(""bad""\)/);
    const page = await (await get("/alerts")).json() as AlertHistoryPage;
    assert.equal(page.malformedLines, 1);
    const restarted = await new AlertLogger(file).query({ alertId: "entry-1", event: "webhook_executed" });
    assert.equal(restarted.entries[0]?.id, liveId);
  });

  it("matches only recorded orders and recovers timed-out orders by client order ID", async () => {
    const response = await get("/alerts/" + liveId + "/reconciliation");
    assert.equal(response.status, 200);
    const report = await response.json() as ReconciliationReport;
    const alert = report.alerts[0];
    assert.equal(alert?.status, "reconciled");
    assert.deepEqual(alert?.orders.map((item) => [item.oid, item.role]), [[101, "order"], [102, "protection"]]);
    const entry = alert?.orders[0];
    assert.equal(entry?.fills.length, 2);
    assert.equal(entry?.filledSize, 0.003);
    assert(Math.abs((entry?.averageFillPrice ?? 0) - 100200) < 0.000001);
    assert.equal(entry?.slippageBps, 20);
    assert.equal(report.summary.closedPnl, 3);

    const timeout = await (await get("/alerts/" + timeoutId + "/reconciliation")).json() as ReconciliationReport;
    assert.equal(timeout.alerts[0]?.orders[0]?.oid, 103);
    assert.equal(timeout.alerts[0]?.orders[0]?.status, "canceled");

    const batch = await get("/reconciliation?mode=live&format=csv&limit=2");
    assert.equal(batch.status, 200);
    assert.match(await batch.text(), /"averageFillPrice"/);
    assert.equal((await get("/alerts/missing/reconciliation")).status, 404);
  });

  it("rejects invalid queries and reports exchange and configuration errors", async () => {
    for (const query of [
      "limit=0", "limit=201", "offset=-1", "offset=5001", "event=unknown",
      "mode=other", "from=2026-02-30", "from=2027-01-02&to=2027-01-01",
      "format=xml", "symbol=BTC&symbol=ETH", "unknown=1",
    ]) {
      assert.equal((await get("/alerts?" + query)).status, 400, query);
    }
    assert.equal((await get("/reconciliation?limit=26")).status, 400);
    failReads = true;
    try {
      assert.equal((await get("/alerts/" + liveId + "/reconciliation")).status, 502);
    } finally {
      failReads = false;
    }
    const noAccount = loadConfig({ WEBHOOK_SECRET: WEBHOOK });
    await assert.rejects(new AlertReconciler(noAccount, reader).reconcile([]), /HYPERLIQUID_ACCOUNT_ADDRESS/);
  });

  it("keeps bounded memory history and skips dry runs and mismatched contexts", async () => {
    const dryConfig = loadConfig({ WEBHOOK_SECRET: WEBHOOK, HYPERLIQUID_TESTNET: "false", HYPERLIQUID_ACCOUNT_ADDRESS: ACCOUNT });
    const logger = new AlertLogger();
    const dryServer = createWebhookServer(dryConfig, { alertLogger: logger });
    const dryUrl = await listen(dryServer);
    try {
      assert.equal((await fetch(dryUrl + "/alerts", { headers: { "x-webhook-secret": WEBHOOK } })).status, 200);
    } finally {
      await close(dryServer);
    }
    for (let i = 0; i < 502; i++) {
      dryId = await logger.log({ ts: new Date().toISOString(), event: "webhook_executed", clientIp: "", statusCode: 200, dryRun: true });
    }
    const page = await logger.query({ limit: 1 });
    assert.equal(page.total, 500);
    assert.equal(page.entries[0]?.id, dryId);

    const ts = new Date().toISOString();
    const base = { ts, event: "webhook_executed" as const, clientIp: "", statusCode: 200, dryRun: false };
    const calls = readCalls;
    const report = await new AlertReconciler(config(), reader).reconcile([
      { ...base, dryRun: true },
      { ...base, event: "webhook_duplicate" },
      { ...base, network: "mainnet", orders: [{ oid: 101, role: "order" }] },
      { ...base, account: "0x3333333333333333333333333333333333333333", orders: [{ oid: 101, role: "order" }] },
      { ...base },
    ]);
    assert.deepEqual(report.alerts.map((item) => item.status), ["dry_run", "skipped", "context_mismatch", "context_mismatch", "unlinked"]);
    assert.equal(readCalls, calls);
  });

  it("paginates fills without counting overlapping fills twice", async () => {
    const time = Date.now() - 1000;
    const first = Array.from({ length: 2000 }, (_, i) => fill(101, 10000 + i, time + (i === 1999 ? 1 : 0), "100", "0.01"));
    const requests: GetUserFillsByTimeRequest[] = [];
    const paged: ReconciliationClient = {
      getOrderStatus: reader.getOrderStatus,
      async getUserFillsByTime(params) {
        requests.push(params);
        if (requests.length === 1) return first;
        return [first[1999]!, fill(101, 50000, time + 2, "100", "0.01")];
      },
    };
    const entry = {
      ts: new Date(tradeTime).toISOString(), event: "webhook_executed" as const, clientIp: "",
      statusCode: 200, dryRun: false, orders: [{ oid: 101, role: "order" as const }],
    };
    const report = await new AlertReconciler(config(), paged).reconcile([entry, entry]);
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.startTime, time + 1);
    assert.equal(report.alerts[0]?.orders[0]?.fills.length, 2001);
    assert.equal(report.summary.fillCount, 2001);
    assert.equal(report.fillsTruncated, false);
  });

  it("extracts bracket orders and validates report queries", () => {
    assert.deepEqual(collectRecordedOrders({
      action: "limit",
      protective: true,
      orderResponse: { status: "ok", response: { data: { statuses: [{ resting: { oid: 1 } }, { resting: { oid: 2 } }, "waitingForFill"] } } },
    }), [{ oid: 1, role: "order" }, { oid: 2, role: "protection" }]);
    assert.deepEqual(parseAlertHistoryQuery(new URLSearchParams("mode=dry-run")), { limit: 50, offset: 0, mode: "dry-run" });
    assert.equal(historyToCsv([{ value: -2 }], ["value"]), '"value"\n"-2"\n');
  });
});
