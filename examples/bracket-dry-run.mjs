import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { RestClient } from "@siebly/hyperliquid-api";
import { createWebhookServer, loadConfig } from "../dist/index.js";

// Preview bracket alerts against public market data. No private key or signed request is needed.
const args = process.argv.slice(2);
const testnet = args.includes("--testnet");
const coins = args.filter((arg) => arg !== "--testnet");
if (coins.length === 0) coins.push("BTC", "ETH");

const secret = randomBytes(32).toString("hex");
const config = loadConfig({
  WEBHOOK_SECRET: secret,
  DRY_RUN: "true",
  HYPERLIQUID_TESTNET: String(testnet),
  MAX_ORDER_USD: "500",
});
const client = new RestClient({ testnet });
const server = createWebhookServer(config);
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});

try {
  const address = server.address();
  assert(address && typeof address === "object");

  async function send(body) {
    const response = await fetch(`http://127.0.0.1:${address.port}/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Secret": secret },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }

  for (const [index, coin] of coins.entries()) {
    const asset = await client.resolveAsset(coin);
    assert(asset.szDecimals !== undefined, `No size precision for ${coin}`);
    const dex = asset.canonicalName.includes(":") ? asset.canonicalName.split(":")[0] : undefined;
    const mids = await client.getAllMids(dex ? { dex } : {});
    const mid = Number(mids[asset.canonicalName]);
    assert(mid > 0, `No mid price for ${coin}`);
    const size = (100 / mid).toFixed(asset.szDecimals);
    assert(Number(size) > 0, `A $100 preview is below the size precision for ${coin}`);

    const alert = {
      action: "market",
      symbol: asset.canonicalName,
      side: index % 2 === 0 ? "buy" : "sell",
      size,
      takeProfitPercent: 3,
      stopLossPercent: 1.5,
    };
    const preview = await send(alert);
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.result.dryRun, true);
    console.log(JSON.stringify({ symbol: asset.canonicalName, side: alert.side, ...preview.body.result.protectiveExits }, null, 2));

    if (index === 0) {
      const invalid = await send({ ...alert, stopLoss: "1" });
      assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
      console.log(`Invalid bracket rejected: ${invalid.body.error}`);
    }
  }
} finally {
  await new Promise((resolve) => server.close(() => resolve()));
}
