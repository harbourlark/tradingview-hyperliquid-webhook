import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { it } from "node:test";
import { loadConfig } from "../src/config.js";
import { HyperliquidWebhookExecutor, type HyperliquidRestClientLike } from "../src/executor.js";
import { AlertNotifier, verifyNotification } from "../src/notifications.js";
import { createWebhookServer } from "../src/server.js";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
}

it("delivers TradingView alert notifications, retries failures and filters authenticated events", async () => {
  const secret = "test-webhook-secret-123";
  const audit = "test-audit-secret-123";
  const signing = "test-signing-secret-123";
  const received: { path: string; body: any; raw: string; headers: Record<string, unknown> }[] = [];
  let webhookCalls = 0;
  let slackFails = true;
  const receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    const path = req.url ?? "";
    received.push({ path, body: JSON.parse(raw), raw, headers: req.headers });
    if (path === "/receiver") {
      webhookCalls++;
      if (webhookCalls === 1) {
        res.writeHead(429, { "Retry-After": "0" });
        res.end();
        return;
      }
    }
    if (path === "/slack" && slackFails) {
      res.writeHead(400);
      res.end();
      return;
    }
    if (path.startsWith("/bot")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(204);
    res.end();
  });
  const base = await listen(receiver);
  const config = loadConfig({
    WEBHOOK_SECRET: secret,
    AUDIT_SECRET: audit,
    ALLOWED_COINS: "BTC",
    NOTIFY_DISCORD_WEBHOOK_URL: base + "/discord",
    NOTIFY_SLACK_WEBHOOK_URL: base + "/slack",
    NOTIFY_TELEGRAM_BOT_TOKEN: "123:telegram-test-token",
    NOTIFY_TELEGRAM_CHAT_ID: "-100123",
    NOTIFY_WEBHOOK_URL: base + "/receiver",
    NOTIFY_WEBHOOK_SECRET: signing,
  });
  const mappedFetch: typeof fetch = (input, init) => {
    const url = String(input);
    return fetch(url.startsWith("https://api.telegram.org/") ? base + new URL(url).pathname : url, init);
  };
  const notifier = new AlertNotifier(config, { fetch: mappedFetch, retryDelayMs: 1 });
  const unused = async (): Promise<never> => { throw new Error("Unexpected exchange write"); };
  const client: HyperliquidRestClientLike = {
    async getAllMids() { return { BTC: "100000" }; },
    async resolveAsset(symbol) {
      return { canonicalName: symbol, assetId: 0, kind: "perp", szDecimals: 5, maxLeverage: 20 } as Awaited<ReturnType<HyperliquidRestClientLike["resolveAsset"]>>;
    },
    async getOrderBook() { return null; },
    updateLeverage: unused,
    submitMarketOrder: unused,
    submitLimitOrder: unused,
    submitMarketClose: unused,
    cancelOrdersByClientOrderId: unused,
  };
  const server = createWebhookServer(config, { executor: new HyperliquidWebhookExecutor(config, client), notifier });
  const url = await listen(server);
  const post = (body: object, token = secret) => fetch(url + "/webhook", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Webhook-Secret": token },
    body: JSON.stringify(body),
  });
  try {
    const alert = { action: "limit", symbol: "BTC", side: "buy", size: "0.001", price: "90000", alertId: "@everyone " + secret };
    assert.equal((await post(alert, "wrong")).status, 401);
    await notifier.flush();
    assert.equal(received.length, 0);

    const response = await post(alert);
    assert.equal(response.status, 200, await response.text());
    const recordId = response.headers.get("X-Alert-Record-ID");
    await notifier.flush();

    assert.equal((await post(alert)).status, 409);
    assert.equal((await post({ action: "market", symbol: "ETH", side: "buy", size: "1" })).status, 422);
    await notifier.flush();

    const hooks = received.filter((r) => r.path === "/receiver");
    assert.equal(hooks.length, 3);
    assert.equal(hooks[0]!.raw, hooks[1]!.raw);
    for (const hook of hooks) {
      assert(verifyNotification(hook.raw, String(hook.headers["x-tradingview-timestamp"]), String(hook.headers["x-tradingview-signature"]), signing));
      assert.equal(verifyNotification(hook.raw + " ", String(hook.headers["x-tradingview-timestamp"]), String(hook.headers["x-tradingview-signature"]), signing), false);
    }
    assert.equal(hooks[0]!.body.data.id, recordId);
    assert.equal(hooks[0]!.body.data.dryRun, true);
    assert.equal(hooks[2]!.body.data.event, "webhook_guardrail_rejected");
    const serialized = JSON.stringify(received.map((r) => r.body));
    for (const hidden of [secret, audit, signing, "clientIp"]) assert(!serialized.includes(hidden), hidden);
    const discord = received.find((r) => r.path === "/discord")!;
    assert.deepEqual(discord.body.allowed_mentions, { parse: [] });
    assert.equal(received.find((r) => r.path.startsWith("/bot"))!.body.chat_id, "-100123");
    assert.equal(received.filter((r) => r.path === "/slack").length, 2);

    assert.equal((await fetch(url + "/notifications", { headers: { "X-Webhook-Secret": secret } })).status, 401);
    const status = await fetch(url + "/notifications?channel=slack&status=failed", { headers: { "X-Webhook-Secret": audit } });
    assert.equal(status.status, 200);
    const failed = await status.json() as any;
    assert.equal(failed.total, 2);
    assert(!JSON.stringify(failed).includes(base));

    slackFails = false;
    const id = failed.deliveries[0].id;
    const retry = () => fetch(url + "/notifications/" + id + "/retry", { method: "POST", headers: { "X-Webhook-Secret": audit } });
    assert.equal((await retry()).status, 202);
    await notifier.flush();
    assert.equal((await retry()).status, 409);
    assert.equal(notifier.list({ channel: "slack", status: "delivered" }).total, 1);

    let excluded = 0;
    const liveOnlyConfig = loadConfig({
      WEBHOOK_SECRET: secret,
      NOTIFY_SLACK_WEBHOOK_URL: base + "/slack",
      NOTIFY_INCLUDE_DRY_RUN: "false",
    });
    const liveOnly = new AlertNotifier(liveOnlyConfig, {
      fetch: async () => { excluded++; return new Response(null, { status: 204 }); },
    });
    liveOnly.notify({ ts: new Date().toISOString(), event: "webhook_executed", clientIp: "127.0.0.1", statusCode: 200, dryRun: true }, "dry");
    liveOnly.notify({ ts: new Date().toISOString(), event: "webhook_executed", clientIp: "127.0.0.1", statusCode: 200, dryRun: false }, "live");
    await liveOnly.flush();
    assert.equal(excluded, 1);

    assert.throws(() => loadConfig({ WEBHOOK_SECRET: secret, NOTIFY_TELEGRAM_BOT_TOKEN: "123:abc" }), /must be set together/);
    assert.throws(() => loadConfig({ WEBHOOK_SECRET: secret, NOTIFY_WEBHOOK_URL: base, NOTIFY_WEBHOOK_SECRET: "" }), /NOTIFY_WEBHOOK_SECRET/);
    assert.throws(() => loadConfig({ WEBHOOK_SECRET: secret, NOTIFY_DISCORD_WEBHOOK_URL: "http://example.com/private-token" }), (err: Error) => !err.message.includes("private-token"));
  } finally {
    await notifier.close();
    await close(server);
    await close(receiver);
  }
});
