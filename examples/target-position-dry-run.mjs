import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { RestClient } from "@siebly/hyperliquid-api";
import { createWebhookServer, HyperliquidWebhookExecutor, loadConfig } from "../dist/index.js";

// Read-only preview. Never creates a signing client.
const args = process.argv.slice(2);
const testnet = args.includes("--testnet");
const accountAddress = process.env.HYPERLIQUID_ACCOUNT_ADDRESS?.trim();
const secret = randomBytes(32).toString("hex");
const config = loadConfig({
  WEBHOOK_SECRET: secret,
  DRY_RUN: "true",
  HYPERLIQUID_TESTNET: String(testnet),
  HYPERLIQUID_ACCOUNT_ADDRESS: accountAddress || "",
  MAX_ORDER_USD: "500",
});
const client = new RestClient({ testnet, accountAddress });
const noWrite = async () => { throw new Error("This example never submits signed requests."); };
const margin = { accountValue: "1000", totalMarginUsed: "0", totalNtlPos: "0", totalRawUsd: "1000" };
const previewClient = accountAddress ? client : {
  getAllMids: client.getAllMids.bind(client),
  resolveAsset: client.resolveAsset.bind(client),
  getOrderBook: client.getOrderBook.bind(client),
  getFrontendOpenOrders: async () => [],
  getPerpAccountSummary: async () => ({
    assetPositions: [{
      type: "oneWay",
      position: {
        coin: "ETH",
        szi: "0.02",
        cumFunding: { allTime: "0", sinceChange: "0", sinceOpen: "0" },
        entryPx: null,
        leverage: { type: "cross", value: 1 },
        liquidationPx: null,
        maxLeverage: 1,
        positionValue: "0",
        returnOnEquity: "0",
        marginUsed: "0",
        unrealizedPnl: "0",
      },
    }],
    crossMaintenanceMarginUsed: "0",
    crossMarginSummary: margin,
    marginSummary: margin,
    time: Date.now(),
    withdrawable: "1000",
  }),
  updateLeverage: noWrite,
  submitMarketOrder: noWrite,
  submitLimitOrder: noWrite,
  submitMarketClose: noWrite,
  cancelOrdersByClientOrderId: noWrite,
};
const executor = new HyperliquidWebhookExecutor(config, previewClient);
const server = createWebhookServer(config, { executor });
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});

try {
  const address = server.address();
  assert(address && typeof address === "object");
  console.log(accountAddress ? "Reading public account positions." : "Using a simulated ETH position of 0.02 ETH.");
  for (const targetNotionalUsd of ["-120", "120", "0"]) {
    const response = await fetch(`http://127.0.0.1:${address.port}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Secret": secret },
      body: JSON.stringify({
        action: "set_position",
        symbol: "ETH",
        targetNotionalUsd,
        cancelOpenOrders: true,
      }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.result.dryRun, true);
    console.log(JSON.stringify({
      targetNotionalUsd,
      network: body.result.network,
      midPrice: body.result.midPrice,
      position: body.result.position,
    }, null, 2));
  }
} finally {
  await new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}
