# tradingview-hyperliquid-webhook

[![CI](https://github.com/harbourlark/tradingview-hyperliquid-webhook/actions/workflows/ci.yml/badge.svg)](https://github.com/harbourlark/tradingview-hyperliquid-webhook/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/tradingview-hyperliquid-webhook.svg)](https://www.npmjs.com/package/tradingview-hyperliquid-webhook)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Licence: MIT](https://img.shields.io/badge/Licence-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A self-hosted TypeScript webhook server that receives TradingView alert payloads and routes perpetual orders to Hyperliquid using [`@siebly/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api), the Siebly Hyperliquid API SDK for JavaScript and TypeScript ([Hyperliquid API SDK documentation](https://docs.siebly.com/hyperliquid/)).

## Contents

- [Architecture](#architecture)
- [Features](#features)
- [Install from npm](#install-from-npm)
- [Quick start from source](#quick-start-from-source)
- [Setup guide](#setup-guide)
- [Example output (Hyperliquid mainnet dry-run)](#example-output-hyperliquid-mainnet-dry-run)
- [Programmatic usage](#programmatic-usage)
- [HTTP API reference](#http-api-reference)
- [TradingView alert JSON templates](#tradingview-alert-json-templates)
- [Take-profit and stop-loss bracket orders](#take-profit-and-stop-loss-bracket-orders)
- [TradingView target position alerts](#tradingview-target-position-alerts)
- [Alert history and fill reconciliation](#alert-history-and-fill-reconciliation)
- [TradingView alert notifications for Discord, Slack and Telegram](#tradingview-alert-notifications-for-discord-slack-and-telegram)
- [Payload field reference](#payload-field-reference)
- [Symbol names](#symbol-names)
- [Configuration](#configuration)
- [Security checklist](#security-checklist)
- [Troubleshooting and FAQ](#troubleshooting-and-faq)
- [Related tools and Siebly TypeScript SDK ecosystem](#related-tools-and-siebly-typescript-sdk-ecosystem)

## Architecture

```
TradingView Alert (POST JSON)
        |
        v
HTTPS Reverse Proxy (Caddy / Nginx + TLS + IP allowlist)
        |
        v
tradingview-hyperliquid-webhook (node:http, strict TypeScript)
  |- Constant-time secret check (X-Webhook-Secret or body.secret)
  |- Alert deduplication window (alertId or canonical SHA-256 hash)
  |- Payload schema validation, ALLOWED_COINS & MAX_ORDER_USD guardrails
  |- Live L2 order book dry-run simulation (VWAP, spread & slippage in bps)
  |- Optional JSONL alert log (ALERT_LOG_PATH) & GET /metrics endpoint
        |
        v
@siebly/hyperliquid-api (RestClient)
  |- resolveAsset() / getOrderBook() / getAllMids()
  |- updateLeverage()
  |- submitMarketOrder() / submitLimitOrder()
  |- submitOrder() (entry with take-profit and stop-loss, position exits)
  |- submitMarketClose() / cancelOrdersByClientOrderId()
        |
        v
Hyperliquid (Testnet or Mainnet)
```

## Features

- **Zero framework overhead**: built on Node.js `node:http` and strict TypeScript with [`@siebly/hyperliquid-api`](https://www.npmjs.com/package/@siebly/hyperliquid-api) as the only runtime dependency. Read the [Hyperliquid API SDK documentation](https://docs.siebly.com/hyperliquid/) for full client options.
- **Duplicate-alert deduplication**: tracks recent alerts for `DEDUPE_WINDOW_MS` (default `60000` ms) by optional `alertId` or a canonical SHA-256 hash of the payload (ignoring `secret`), returning HTTP `409` so TradingView retries do not double-fill an order.
- **Live L2 order book dry-run simulation**: when `DRY_RUN=true`, `market` and `limit` alerts fetch the live L2 order book via `RestClient.getOrderBook()` (no API key required) and return the simulated VWAP fill price, best bid and ask, spread in bps, estimated slippage in bps, notional value, levels consumed, and whether a limit price would cross the spread.
- **Pre-trade guardrails**: constant-time shared-secret verification, optional `ALLOWED_IPS` filtering, optional `ALLOWED_COINS` allowlist, a 16 KB body size limit, and a configurable per-order USD notional cap (`MAX_ORDER_USD` or `MAX_NOTIONAL_USD`) returning HTTP `422` on guardrail rejections.
- **Honest execution results**: when `DRY_RUN=false`, an order or cancel that Hyperliquid rejects inside the response (for example a minimum order value or post-only rejection) returns HTTP `422` with `EXCHANGE_REJECTED` instead of a misleading `200`.
- **Observability and audit logging**: `GET /metrics` exposes server mode, uptime, active deduplication keys, and alert outcome counters; optional `ALERT_LOG_PATH` appends structured JSONL execution and rejection records.
- **Alert history and reconciliation**: authenticated endpoints filter and export alert history and match recorded orders to Hyperliquid order statuses and fills.
- **Alert notifications**: optional Discord, Slack and Telegram messages and signed outgoing webhooks for processed, rejected and failed alerts.
- **Order actions**: supports `market`, `limit`, `close`, `protect`, `set_position`, and `cancel_cloid` alerts, plus optional `leverage` and `marginMode` (`cross` or `isolated`) updates.
- **Take-profit and stop-loss bracket orders**: attach fixed-price or percentage-based exits to a Hyperliquid market or limit entry in a single request, or add protective exits to an existing position, including HIP-3 perpetuals.
- **Library or CLI**: run directly via `npx` or import `createWebhookServer` and `loadConfig` into an existing Node.js service.

## Install from npm

Run directly with `npx`:

```bash
WEBHOOK_SECRET=change-me-to-a-long-random-string npx tradingview-hyperliquid-webhook
```

Or install globally:

```bash
npm install -g tradingview-hyperliquid-webhook
WEBHOOK_SECRET=change-me-to-a-long-random-string tradingview-hyperliquid-webhook
```

The npm package ships the compiled server only. Copy the environment values from the [`.env.example`](https://github.com/harbourlark/tradingview-hyperliquid-webhook/blob/main/.env.example) file in this repository, or export them in your shell or process manager.

## Quick start from source

```bash
git clone https://github.com/harbourlark/tradingview-hyperliquid-webhook.git
cd tradingview-hyperliquid-webhook
npm install
npm run build
cp .env.example .env
```

Edit `.env` and set a strong `WEBHOOK_SECRET`, then start the server:

```bash
set -a && source .env && set +a
npm start
```

Check health and runtime counters:

```bash
curl http://localhost:3000/health
curl http://localhost:3000/metrics
```

Take-profit, stop-loss, `protect` alerts, alert history and fill reconciliation are available in the source repository. Run from source until these features are included in a future npm release.

Run the unit suite and the live mainnet dry-run smoke check (no private key required):

```bash
npm test
npm run smoke
```

## Setup guide

1. **Generate a webhook secret.** Use a long random value, for example `openssl rand -hex 32`, and set it as `WEBHOOK_SECRET`.
2. **Start in dry-run mode on testnet.** The defaults are `DRY_RUN=true` and `HYPERLIQUID_TESTNET=true`. In this mode the server validates, deduplicates, and simulates alerts against the live order book, and never signs or submits anything.
3. **Expose the server over HTTPS.** TradingView only sends webhooks to ports 80 and 443, so put Caddy, Nginx, or a cloud load balancer with TLS in front of the Node.js process and route `/webhook` to it. Keep `/health` and `/metrics` private to your own network.
4. **Restrict source IPs.** Set `ALLOWED_IPS` to the IP addresses TradingView publishes for webhook delivery, or enforce the same list in the reverse proxy or firewall. See [Security checklist](#security-checklist) for how `X-Forwarded-For` is handled.
5. **Create the TradingView alert.** In the alert dialog, enable **Webhook URL**, enter `https://your-domain.example/webhook`, and paste one of the [JSON templates](#tradingview-alert-json-templates) into the message box. TradingView sends the message as the POST body.
6. **Send test alerts and read the responses.** Check the server logs, `GET /metrics`, and optionally `ALERT_LOG_PATH`. Confirm each template returns `200` with `"dryRun": true` and sensible `orderBookSimulation` values.
7. **Move to testnet live orders.** Create a dedicated Hyperliquid API wallet (agent wallet) on testnet, set `HYPERLIQUID_PRIVATE_KEY` to its private key and `HYPERLIQUID_ACCOUNT_ADDRESS` to the main account address it trades for, then set `DRY_RUN=false` while keeping `HYPERLIQUID_TESTNET=true`.
8. **Move to mainnet last.** Only after testnet alerts behave as expected, set `HYPERLIQUID_TESTNET=false`, keep a conservative `MAX_ORDER_USD`, and set `ALLOWED_COINS` to the markets your alerts use.

### Running with a process manager

Example systemd unit (`/etc/systemd/system/tradingview-hyperliquid-webhook.service`):

```ini
[Unit]
Description=TradingView Hyperliquid webhook server
After=network-online.target

[Service]
WorkingDirectory=/opt/tradingview-hyperliquid-webhook
EnvironmentFile=/opt/tradingview-hyperliquid-webhook/.env
ExecStart=/usr/bin/node dist/index.js
Restart=on-failure
User=webhook
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

Keep `.env` readable only by the service user (`chmod 600 .env`).

## Example output (Hyperliquid mainnet dry-run)

Captured on 27 December 2026 at about 15:33 UK with `DRY_RUN=true`, `HYPERLIQUID_TESTNET=false`, `ALLOWED_COINS=BTC,ETH`, `MAX_ORDER_USD=500`, and `DEDUPE_WINDOW_MS=60000`:

```bash
curl -s -X POST http://127.0.0.1:3000/webhook \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: your-webhook-secret" \
  -d '{"action":"market","symbol":"BTC","side":"buy","size":"0.005","alertId":"tv-btc-breakout-001"}'
```

Example HTTP `200` response with live Hyperliquid mainnet L2 order book simulation:

```json
{
  "ok": true,
  "dedupeKey": "id:tv-btc-breakout-001",
  "result": {
    "dryRun": true,
    "network": "mainnet",
    "action": "market",
    "symbol": "BTC",
    "assetIndex": 0,
    "alertId": "tv-btc-breakout-001",
    "midPrice": "49927.5",
    "estimatedNotionalUsd": 249.64,
    "orderBookSimulation": {
      "bestBid": 49927,
      "bestAsk": 49928,
      "midPrice": 49927.5,
      "spreadUsd": 1,
      "spreadBps": 0.2,
      "vwapFillPrice": 49928,
      "estimatedSlippageBps": 0.1,
      "estimatedNotionalUsd": 249.64,
      "filledSize": 0.005,
      "unfilledSize": 0,
      "levelsConsumed": 1,
      "bookDepthComplete": true,
      "bookTime": 1798385608795
    }
  }
}
```

Dry-run `limit` sell for ETH (`{"action":"limit","symbol":"ETH","side":"sell","size":"0.05","price":"2000","postOnly":true,"alertId":"eth-limit-1"}`). For limit alerts, `result.estimatedNotionalUsd` is `size * price`, while `orderBookSimulation.estimatedNotionalUsd` is the value of the simulated walk through the book:

```json
{
  "ok": true,
  "dedupeKey": "id:eth-limit-1",
  "result": {
    "dryRun": true,
    "network": "mainnet",
    "action": "limit",
    "symbol": "ETH",
    "assetIndex": 1,
    "alertId": "eth-limit-1",
    "midPrice": "1596.25",
    "estimatedNotionalUsd": 100,
    "orderBookSimulation": {
      "bestBid": 1596.2,
      "bestAsk": 1596.3,
      "midPrice": 1596.25,
      "spreadUsd": 0.1,
      "spreadBps": 0.63,
      "vwapFillPrice": 1596.2,
      "estimatedSlippageBps": 0.31,
      "estimatedNotionalUsd": 79.81,
      "filledSize": 0.05,
      "unfilledSize": 0,
      "levelsConsumed": 1,
      "bookDepthComplete": true,
      "bookTime": 1798385608795,
      "wouldCrossBook": false
    }
  }
}
```

Dry-run `close` alerts only resolve the market, because no position is read in dry-run mode:

```json
{
  "ok": true,
  "dedupeKey": "id:btc-close-1",
  "result": {
    "dryRun": true,
    "network": "mainnet",
    "action": "close",
    "symbol": "BTC",
    "assetIndex": 0,
    "alertId": "btc-close-1"
  }
}
```

Resending the same `alertId` within `DEDUPE_WINDOW_MS` returns HTTP `409`:

```json
{
  "ok": false,
  "duplicate": true,
  "dedupeKey": "id:tv-btc-breakout-001",
  "retryAfterMs": 58970,
  "error": "Duplicate alert ignored within deduplication window."
}
```

Sending a coin outside `ALLOWED_COINS` returns HTTP `422`:

```json
{
  "ok": false,
  "code": "COIN_NOT_ALLOWED",
  "error": "Coin \"SOL\" is not in ALLOWED_COINS (BTC, ETH)."
}
```

## Programmatic usage

You can embed the webhook server inside your own TypeScript or Node.js application:

```ts
import { createWebhookServer, loadConfig } from "tradingview-hyperliquid-webhook";

const config = loadConfig({
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET,
  DRY_RUN: "true",
  HYPERLIQUID_TESTNET: "false",
  ALLOWED_COINS: "BTC,ETH",
  MAX_ORDER_USD: "500",
  DEDUPE_WINDOW_MS: "60000",
  ALERT_LOG_PATH: "./logs/alerts.jsonl",
});

const server = createWebhookServer(config);
server.listen(config.port, config.host);
```

## HTTP API reference

### `GET /health`

Queries Hyperliquid `getAllMids()` via `@siebly/hyperliquid-api` to confirm upstream reachability and returns live market count, version, uptime, and alert counters. `marketsCount` counts every entry in the default `allMids` response, including spot entries.

```json
{
  "status": "ok",
  "version": "1.1.0",
  "dryRun": true,
  "uptimeSec": 0,
  "counts": {
    "received": 0,
    "executed": 0,
    "dryRunExecuted": 0,
    "duplicateRejected": 0,
    "guardrailRejected": 0,
    "authRejected": 0,
    "invalidPayload": 0,
    "failed": 0
  },
  "ok": true,
  "network": "mainnet",
  "marketsCount": 1548
}
```

### `GET /metrics`

Returns server mode, active guardrails, deduplication cache count, uptime, and per-outcome webhook counters without making an upstream exchange request.

```json
{
  "status": "ok",
  "version": "1.1.0",
  "dryRun": true,
  "network": "mainnet",
  "startedAt": "2026-12-27T15:33:27.650Z",
  "uptimeSec": 2,
  "dedupeWindowMs": 60000,
  "activeDedupeKeys": 3,
  "allowedCoins": ["BTC", "ETH"],
  "maxNotionalUsd": 500,
  "alertLogEnabled": false,
  "counts": {
    "received": 8,
    "executed": 3,
    "dryRunExecuted": 3,
    "duplicateRejected": 1,
    "guardrailRejected": 3,
    "authRejected": 1,
    "invalidPayload": 0,
    "failed": 0
  }
}
```

| Counter | Incremented when |
| --- | --- |
| `received` | Any `POST /webhook` request arrives |
| `executed` | An alert is simulated (dry-run) or executed on Hyperliquid |
| `dryRunExecuted` | Subset of `executed` that ran in dry-run mode |
| `duplicateRejected` | HTTP `409` duplicate within `DEDUPE_WINDOW_MS` |
| `guardrailRejected` | HTTP `422` `COIN_NOT_ALLOWED`, `MAX_NOTIONAL_EXCEEDED`, or `NOTIONAL_UNVERIFIED` |
| `authRejected` | HTTP `401` bad secret or HTTP `403` IP not allowed |
| `invalidPayload` | HTTP `400` body or field validation error, unknown market, or spot/outcome market |
| `failed` | HTTP `500` upstream error, or HTTP `422` `EXCHANGE_REJECTED` |

### `POST /webhook`

Accepts a JSON alert payload (maximum 16 KB). Authenticate by setting the `X-Webhook-Secret` HTTP header or by including `"secret"` in the JSON body. If the header is present, it is used and the body `secret` is ignored.

| Status | Meaning |
| --- | --- |
| `200` | Payload validated and executed (or simulated against live L2 order book when `DRY_RUN=true`) |
| `400` | Empty, oversized (> 16 KB), invalid JSON, invalid payload fields, unknown market, or a spot/outcome market |
| `401` | Missing or mismatched webhook secret |
| `403` | Client IP is not in `ALLOWED_IPS` |
| `404` | Unknown route or unsupported HTTP method |
| `409` | Duplicate alert ignored within `DEDUPE_WINDOW_MS` |
| `422` | Rejected by pre-trade guardrail (`COIN_NOT_ALLOWED`, `MAX_NOTIONAL_EXCEEDED`, `NOTIONAL_UNVERIFIED`) or by Hyperliquid (`EXCHANGE_REJECTED`, `PARTIAL_BRACKET`, `PARTIAL_POSITION`) |
| `500` | Upstream request error, signing error, or unexpected failure |
| `503` | `GET /health` failed to reach Hyperliquid |

Requests that fail after passing deduplication release their deduplication key, so a corrected retry of the same alert is not treated as a duplicate. The exceptions are `PARTIAL_BRACKET` and `PARTIAL_POSITION`, which retain the key because part of the alert may already be live.

## TradingView alert JSON templates

Configure your TradingView alert webhook URL to point at `https://your-domain.example/webhook` behind TLS (Caddy, Nginx, or a cloud load balancer) and paste one of the JSON templates below into the alert message box.

Note that `side` accepts `"buy"`, `"sell"`, `"long"`, or `"short"`. Include an optional `alertId` (such as TradingView's bar timestamp) for explicit idempotency. TradingView replaces placeholders such as `{{time}}`, `{{close}}`, and `{{ticker}}` before sending the message.

### Market entry with leverage and `alertId`

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "btc-entry-{{time}}",
  "action": "market",
  "symbol": "BTC",
  "side": "buy",
  "size": "0.002",
  "leverage": 3,
  "marginMode": "cross",
  "maxSlippage": 0.01
}
```

### Reduce-only market exit

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "btc-exit-{{time}}",
  "action": "market",
  "symbol": "BTC",
  "side": "sell",
  "size": "0.002",
  "reduceOnly": true
}
```

### Post-only limit order

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "eth-limit-{{time}}",
  "action": "limit",
  "symbol": "ETH",
  "side": "sell",
  "size": "0.1",
  "price": "3500",
  "postOnly": true,
  "timeInForce": "GTC"
}
```

### Limit order priced from the alert bar close

`size` and `price` accept numbers or numeric strings, so a quoted placeholder works:

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "sol-limit-{{time}}",
  "action": "limit",
  "symbol": "SOL",
  "side": "buy",
  "size": "1",
  "price": "{{close}}",
  "timeInForce": "GTC"
}
```

Hyperliquid enforces price precision rules, and prices that violate them are rejected rather than rounded. Check the dry-run response and server log if a placeholder price is rejected.

### Market close position

Closes the whole open position for the coin. Add `"size"` to close only part of it.

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "btc-close-{{time}}",
  "action": "close",
  "symbol": "BTC"
}
```

### HIP-3 perpetual market

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "aapl-entry-{{time}}",
  "action": "market",
  "symbol": "xyz:AAPL",
  "side": "buy",
  "size": "0.5"
}
```

### Cancel by client order ID

`clientOrderId` must be `0x` followed by 32 hex characters. Set the same `clientOrderId` on the earlier `limit` alert that placed the resting order.

```json
{
  "secret": "replace-with-a-long-random-secret",
  "action": "cancel_cloid",
  "symbol": "ETH",
  "clientOrderId": "0x00000000000000000000000000000001"
}
```

### Pine Script `alert()` JSON helper

When triggering alerts dynamically from Pine Script, serialise the fields to valid JSON before passing the message to `alert()`, including `str.tostring(time)` in `alertId` so retries on the same bar are deduplicated:

```pinescript
alertId = syminfo.ticker + "-" + str.tostring(time)
payload = '{"secret":"replace-with-a-long-random-secret","alertId":"' + alertId + '","action":"market","symbol":"BTC","side":"buy","size":"0.002","maxSlippage":0.01}'
alert(payload, alert.freq_once_per_bar_close)
```

## Take-profit and stop-loss bracket orders

Add take-profit, stop-loss, or both to a `market` or `limit` alert. The server sends the entry and its exits together through `RestClient.submitOrder()` in [`@siebly/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api), using Hyperliquid's `normalTpsl` grouping. Each exit is a reduce-only order on the opposite side, with the same size as the entry.

### Percentage-based bracket

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "btc-bracket-{{time}}",
  "action": "market",
  "symbol": "BTC",
  "side": "buy",
  "size": "0.002",
  "takeProfitPercent": 3,
  "stopLossPercent": 1.5
}
```

Both percentage fields use whole percentages, so `3` means 3%. A market entry calculates percentages from the current mid price, and a limit entry uses its limit price. Calculated trigger prices are rounded to the market's Hyperliquid price precision.

### Fixed-price bracket on a limit entry

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "eth-short-bracket-{{time}}",
  "action": "limit",
  "symbol": "ETH",
  "side": "short",
  "size": "0.05",
  "price": "3000",
  "takeProfit": "2850",
  "stopLoss": "3100",
  "clientOrderId": "0x00000000000000000000000000000001"
}
```

For a long entry, take-profit must be above the reference price and stop-loss below it. For a short entry, the directions are reversed. Invalid levels return HTTP `400` before any leverage update or order is sent.

### Protect an existing position

Send a `protect` alert to add exits after an entry, including after a partial fill. The server reads the open position, including HIP-3 markets, and infers the exit direction. Omit `size` to use the entire current position size. The resulting orders have a fixed size.

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "eth-protect-{{time}}",
  "action": "protect",
  "symbol": "ETH",
  "takeProfitPercent": 2,
  "stopLossPercent": 1
}
```

Set `HYPERLIQUID_ACCOUNT_ADDRESS` to the main account address so the server can read public positions, including in dry-run mode. For `protect`, percentages are calculated from the current mid price, not the original entry price. These are independent reduce-only trigger orders: a `protect` alert does not replace or cancel existing exits, and filling one independent exit does not necessarily cancel the other.

### Preview brackets without signing

```bash
npm run example:brackets
npm run example:brackets -- --testnet BTC ETH
npm run example:brackets -- BTC "xyz:AAPL"
```

The example starts a local dry-run server and previews a $100 long and short entry using public market data. The webhook response includes `result.protectiveExits` with the reference price, size, trigger prices, limit prices, and client order IDs in both dry-run and live mode.

### Behaviour and cancellation

- Hyperliquid triggers take-profit and stop-loss orders on the mark price. Each exit then places a market order with a 10% price boundary from its trigger price. `maxSlippage` controls only the market entry.
- Attached exits activate when the entry fully fills. If a market or IOC entry reports a partial fill, the response includes a message in `result.warnings`; check the position and use `protect` to add exits to the remaining position if needed.
- Cancelling an unfilled parent entry also cancels its attached exits. If you close a position with a `close` alert, check Hyperliquid and cancel any protective orders that remain.
- If you supply a `clientOrderId`, the server derives repeatable client order IDs for both exits from it. Otherwise it generates random ones. Read `result.protectiveExits.exits[].clientOrderId` from the response or the `ALERT_LOG_PATH` audit log, and use a `cancel_cloid` alert to cancel an exit.
- If Hyperliquid rejects a protective order after accepting the entry, the server returns HTTP `422` with `PARTIAL_BRACKET`, the exchange response, and the planned exits. It retains the deduplication key, because retrying could open a second position. Check your position and open orders on Hyperliquid before sending another alert with a new `alertId`.
- Use a dedicated Hyperliquid API wallet with only the minimum permissions needed for trading, never your main wallet key. Restrict the webhook to TradingView's IP addresses with `ALLOWED_IPS`, and apply strict IP whitelists to any centralised exchange API keys used alongside it.

Further reading: [Siebly Hyperliquid SDK documentation](https://docs.siebly.com/hyperliquid/) and [Hyperliquid's take-profit and stop-loss order rules](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/take-profit-and-stop-loss-orders-tp-sl).

## TradingView target position alerts

Send `set_position` to move a Hyperliquid perpetual position to a signed target. Positive values are long, negative values are short, and zero closes the position. The server reads the current position and submits an immediate-or-cancel order for the difference. For example, an ETH position of 0.05 ETH with a target of 0.1 ETH produces a buy order for 0.05 ETH.

For a TradingView strategy alert that triggers on order fills, use:

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "eth-position-{{timenow}}",
  "action": "set_position",
  "symbol": "ETH",
  "targetSize": "{{strategy.position_size}}"
}
```

Specify exactly one target:

- `targetSize`: signed quantity in units of the coin.
- `targetNotionalUsd`: signed position value, divided by the current mid price.
- `targetEquityPercent`: signed percentage of `marginSummary.accountValue`. With an account value of 1,000 USDC, `-30` targets a short position worth 300 USDC. HIP-3 markets use the account summary for that DEX. Unified and portfolio margin accounts can report a different perpetual account value; use `targetSize` or `targetNotionalUsd` for those accounts.

The following alert sets a short HIP-3 position and replaces existing orders in that market:

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "aapl-position-{{timenow}}",
  "action": "set_position",
  "symbol": "xyz:AAPL",
  "targetNotionalUsd": "-150",
  "tolerancePercent": 5,
  "cancelOpenOrders": true,
  "takeProfitPercent": 3,
  "stopLossPercent": 1.5
}
```

Targets are rounded towards zero to the market's size precision. A non-zero target that rounds to zero is rejected. If the position already matches the rounded target, no adjustment order is sent. Optional `tolerancePercent` skips adjustments when the difference, divided by the absolute target size, is within that percentage. A zero target always closes any remaining position.

Reductions and closes use reduce-only orders. A reversal first closes the entire existing position with a reduce-only order, then opens the opposite position only if the close filled completely. If `clientOrderId` is supplied for a reversal, the closing order uses it and the opening order receives a derived client order ID.

`MAX_ORDER_USD` applies to the combined value, at mid price, of all adjustment orders when the alert opens or increases exposure, including both legs of a reversal. Alerts that only reduce or close a position can exceed this cap. All checks run before the server changes leverage, cancels orders or submits orders. Optional leverage updates apply only when the adjustment opens or increases exposure.

By default, existing open orders remain on the exchange. Set `cancelOpenOrders` to `true` to cancel every open order for this symbol, including take-profit and stop-loss orders, before submitting the adjustment. Cancellation also runs when the position already matches the target.

With `takeProfit`, `stopLoss`, `takeProfitPercent` or `stopLossPercent`, the server places independent reduce-only exits after the adjustment, covering the resulting position. Percentages use the mid price read at the start of the alert. These exits do not remove earlier exits unless `cancelOpenOrders` is `true`. If no adjustment is needed, requested exits are skipped with a warning, except when cancellation was requested for a remaining position.

Live alerts handled by the same executor run sequentially. If an order fills only partially, the server stops further adjustment orders and, where possible, protects the resulting position with the requested exits. The HTTP response is `422` with `PARTIAL_POSITION`, and its `position` field contains the completed steps. Check the account before sending another alert.

Set `HYPERLIQUID_ACCOUNT_ADDRESS` to the main account address to preview target positions in dry-run mode. Live execution requires a dedicated API wallet key. Use a trading-only wallet key with minimum permissions and strict IP whitelists wherever the exchange supports them, and restrict incoming webhook requests with `ALLOWED_IPS`.

```bash
npm run example:positions
HYPERLIQUID_ACCOUNT_ADDRESS=0x0000000000000000000000000000000000000001 npm run example:positions -- --testnet
```

Without an account address, the example uses live public market data and a simulated ETH position of 0.02 ETH. With an account address, it reads that account's public positions. Both modes are dry runs. See the [Siebly Hyperliquid SDK documentation](https://docs.siebly.com/hyperliquid/) and [Siebly](https://siebly.com) for other exchange SDKs.

## Alert history and fill reconciliation

The server keeps the latest 500 alert records in memory. Set `ALERT_LOG_PATH` to retain records across restarts. Each new record has a unique `id`, returned to the sender of a successful alert in the `X-Alert-Record-ID` response header.

- `GET /alerts` lists alert records, newest first.
- `GET /alerts/:id/reconciliation` reads the current Hyperliquid order status and fills for one record.
- `GET /reconciliation` reconciles a page of alert records and includes totals.

All three endpoints require the `X-Webhook-Secret` header. Set `AUDIT_SECRET` to a separate long random value to use a different secret for reading history. Otherwise, these endpoints accept `WEBHOOK_SECRET`. Secrets in query parameters are not accepted.

```bash
export ALERT_LOG_PATH=./logs/alerts.jsonl
export AUDIT_SECRET=<long-random-secret>
```

Set these variables before starting the server. With `ALERT_LOG_PATH` configured and the server running:

```bash
# List recent BTC alerts
curl -H "X-Webhook-Secret: $AUDIT_SECRET" \
  "http://localhost:3000/alerts?symbol=BTC&limit=20"

# Reconcile one record using the id returned by /alerts
curl -H "X-Webhook-Secret: $AUDIT_SECRET" \
  "http://localhost:3000/alerts/<record-id>/reconciliation"

# Download recent live-alert reconciliation results as CSV
curl -H "X-Webhook-Secret: $AUDIT_SECRET" \
  "http://localhost:3000/reconciliation?mode=live&limit=10&format=csv" \
  -o reconciliation.csv
```

`/alerts` and `/reconciliation` accept these query parameters:

| Parameter | Description |
| --- | --- |
| `symbol` | Exact market name, case-insensitive, including HIP-3 names such as `xyz:AAPL` |
| `alertId` | Exact TradingView alert ID supplied in the alert body |
| `event` | `webhook_executed`, `webhook_duplicate`, `webhook_guardrail_rejected`, `webhook_failed`, `webhook_auth_rejected` or `webhook_invalid_payload` |
| `mode` | `live` or `dry-run` |
| `from`, `to` | Inclusive start and exclusive end, as a UTC date (`YYYY-MM-DD`) or an ISO 8601 timestamp with a time zone |
| `limit` | Page size. History defaults to 50 (maximum 200). Reconciliation defaults to 10 (maximum 25) |
| `offset` | Number of newest matching records to skip, up to 5000. Use the returned `nextOffset` to read the next page |
| `format` | `json` (default) or `csv`. A CSV response contains the requested page |

For records beyond an offset of 5000, narrow the time range with `from` and `to`. CSV responses include `X-Next-Offset` when more records remain. Invalid or truncated JSONL lines are skipped and counted in `malformedLines`.

Reconciliation requires `HYPERLIQUID_ACCOUNT_ADDRESS`, the public address of the trading account, and uses only public read requests through `@siebly/hyperliquid-api`. It works while the server is in dry-run mode. The report includes each order's current status, remaining size, individual fills, average fill price, filled notional and closed PnL. Protective child orders are included when Hyperliquid returns their identifiers.

Fills are matched by order ID and market. If a live request fails without returning an order ID, the server can look up the `clientOrderId` supplied in that alert. Dry runs, duplicate alerts and cancellation alerts are not matched. Records from another network or account return `context_mismatch`. Older log records can still be listed, but most older records do not contain the order IDs needed for reconciliation.

`slippageBps` compares the average fill price with the midpoint recorded when the alert was processed. A positive value means the buy filled above that midpoint or the sell filled below it. It is omitted when no midpoint was recorded and for protective exits.

Hyperliquid only makes the 10,000 most recent fills available for an account. Each report reads up to 10 pages of 2,000 fills. `fillsTruncated: true` means the pagination limit or timestamps prevented the server from reading every fill in the requested range; reconcile a smaller selection using the time filters.

Run the read-only example against mainnet, or add `--testnet` after `--`:

```bash
HYPERLIQUID_ACCOUNT_ADDRESS=<public-account-address> npm run example:reconciliation
```

Without `ALERT_LOG_PATH`, the example reads three recent public orders from that account. With `ALERT_LOG_PATH`, it reads the existing log without changing it.

## TradingView alert notifications for Discord, Slack and Telegram

The server can send the outcome of authenticated TradingView alerts to Discord, Slack, Telegram and your own signed webhook. Configure any combination of these destinations in the server environment. Notifications are disabled until a destination is set.

```sh
export NOTIFY_DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
export NOTIFY_SLACK_WEBHOOK_URL='https://hooks.slack.com/services/...'
export NOTIFY_TELEGRAM_BOT_TOKEN='YOUR_BOT_TOKEN'
export NOTIFY_TELEGRAM_CHAT_ID='YOUR_CHAT_ID'
export NOTIFY_WEBHOOK_URL='https://example.com/tradingview-alerts'
export NOTIFY_WEBHOOK_SECRET='replace-with-a-separate-long-random-secret'
export NOTIFY_EVENTS='webhook_executed,webhook_failed,webhook_guardrail_rejected'
```

| Variable | Default | Description |
| --- | --- | --- |
| `NOTIFY_DISCORD_WEBHOOK_URL` | empty | Discord incoming webhook URL. Messages do not trigger user or role mentions. |
| `NOTIFY_SLACK_WEBHOOK_URL` | empty | Slack incoming webhook URL |
| `NOTIFY_TELEGRAM_BOT_TOKEN`, `NOTIFY_TELEGRAM_CHAT_ID` | empty | Telegram bot token and destination chat ID; set both together |
| `NOTIFY_WEBHOOK_URL` | empty | Your HTTPS receiver for JSON notifications |
| `NOTIFY_WEBHOOK_SECRET` | empty | Required with `NOTIFY_WEBHOOK_URL`; at least 16 characters. Use a different value from `WEBHOOK_SECRET`. |
| `NOTIFY_EVENTS` | `webhook_executed,webhook_failed,webhook_guardrail_rejected` | Comma-separated events. Additional values: `webhook_duplicate` and `webhook_invalid_payload` for authenticated alerts rejected during execution. |
| `NOTIFY_INCLUDE_DRY_RUN` | `true` | Set to `false` to send notifications only for live alerts |
| `NOTIFY_MAX_ATTEMPTS` | `3` | Attempts per delivery, from 1 to 5 |
| `NOTIFY_TIMEOUT_MS` | `5000` | Timeout per request, from 100 to 30000 milliseconds |

Destination URLs must use HTTPS, except loopback URLs for local testing. Treat chat webhook URLs and bot tokens as secrets. Each Hyperliquid API wallet used by the server should have only the minimum trading permissions required, and any centralised exchange API keys should use strict IP whitelists.

Notifications run in the background, with a separate ordered queue of up to 100 pending messages per destination. A failed notification does not change the response to TradingView and never resubmits an order. The server retries network errors, timeouts, HTTP 408, HTTP 429 and HTTP 5xx responses, respecting `Retry-After` delays of up to 60 seconds. Redirects are not followed. Requests rejected for authentication are not sent to any notification destination.

Messages include the market, action, network, dry-run or live mode, recorded order IDs and errors. They omit the originating IP address and account address and redact configured secrets. On SIGINT or SIGTERM, the CLI waits up to 10 seconds for pending notifications after closing the HTTP server.

### Inspect and retry notification deliveries

```sh
curl -H "X-Webhook-Secret: $AUDIT_SECRET" \
  'http://127.0.0.1:3000/notifications?channel=discord&status=failed&limit=20'

# Retry notification delivery using the delivery id, not the alert record id
curl -X POST -H "X-Webhook-Secret: $AUDIT_SECRET" \
  'http://127.0.0.1:3000/notifications/DELIVERY_ID/retry'
```

These endpoints use `AUDIT_SECRET`, or `WEBHOOK_SECRET` if no audit secret is set. The list is newest first. Pending deliveries and the latest 200 completed deliveries are kept in memory and are lost when the process restarts.

### Verify a signed notification

The custom receiver gets a JSON object containing `type`, `deliveryId` and `data`. `data.id` is the alert record ID, which you can use with `GET /alerts`. Retries keep the same `deliveryId`, also sent as `X-TradingView-Delivery`; use it to discard duplicate deliveries.

`X-TradingView-Signature` is `sha256=` followed by the HMAC-SHA256 of the `X-TradingView-Timestamp` header, a full stop and the raw request body. Verify the raw body before parsing it. The receiver below rejects signatures whose timestamps differ from the current time by more than five minutes.

```js
import { createServer } from "node:http";
import { verifyNotification } from "tradingview-hyperliquid-webhook";

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  const valid = verifyNotification(
    raw,
    String(req.headers["x-tradingview-timestamp"] ?? ""),
    String(req.headers["x-tradingview-signature"] ?? ""),
    process.env.NOTIFY_WEBHOOK_SECRET ?? "",
  );
  if (!valid) {
    res.writeHead(401);
    res.end();
    return;
  }
  console.log(JSON.parse(raw));
  res.writeHead(204);
  res.end();
}).listen(4000, "127.0.0.1");
```

To send dry-run alerts using live Hyperliquid market data to a local signed receiver, run from a source checkout:

```sh
npm run example:notifications
```

## Payload field reference

| Field | Applies to | Required | Notes |
| --- | --- | --- | --- |
| `secret` | all | yes, unless `X-Webhook-Secret` header is sent | Must match `WEBHOOK_SECRET` |
| `action` | all | yes | `market`, `limit`, `close`, `protect`, `set_position`, or `cancel_cloid` (case-insensitive) |
| `symbol` | all | yes | Hyperliquid coin name, see [Symbol names](#symbol-names) |
| `alertId` | all | no | Non-empty string used as the deduplication key |
| `clientOrderId` | all | yes for `cancel_cloid` | `0x` plus 32 hex characters; attached to the order as its cloid |
| `side` | `market`, `limit` | yes | `buy`, `sell`, `long` (buy), or `short` (sell) |
| `size` | `market`, `limit` | yes | Positive number or numeric string, in coin units |
| `size` | `close`, `protect` | no | Omit to close or protect the whole current position |
| `targetSize`, `targetNotionalUsd`, `targetEquityPercent` | `set_position` | exactly one | Signed target position; positive for long, negative for short, zero to close |
| `tolerancePercent` | `set_position` | no | Number from 0 up to, but not including, 100 |
| `cancelOpenOrders` | `set_position` | no | Boolean; cancels all open orders for this symbol before adjusting |
| `price` | `limit` | yes | Positive number or numeric string |
| `postOnly` | `limit` | no | Boolean; sends an ALO order and overrides `timeInForce` |
| `timeInForce` | `limit` | no | `GTC` (default) or `IOC` |
| `reduceOnly` | `market`, `limit` | no | Boolean; reduce-only orders skip the `MAX_ORDER_USD` cap |
| `maxSlippage` | `market`, `close`, `set_position` | no | Fraction greater than 0 and below 1; defaults to `DEFAULT_MAX_SLIPPAGE` |
| `leverage` | `market`, `limit`, `set_position` | no | Positive number; updates leverage before placing the order (live mode only) |
| `takeProfit` | `market`, `limit`, `protect`, `set_position` | no | Absolute take-profit trigger price |
| `stopLoss` | `market`, `limit`, `protect`, `set_position` | no | Absolute stop-loss trigger price |
| `takeProfitPercent` | `market`, `limit`, `protect`, `set_position` | no | Take-profit distance in percent, for example `3` or `"3"`; do not combine with `takeProfit` |
| `stopLossPercent` | `market`, `limit`, `protect`, `set_position` | no | Stop-loss distance in percent, for example `1.5` or `"1.5"`; do not combine with `stopLoss` |
| `marginMode` | `market`, `limit`, `set_position` | no | `cross` (default) or `isolated`; used with `leverage` |

`leverage`, `maxSlippage`, and boolean fields must be JSON numbers and booleans, not quoted strings.

## Symbol names

- Use Hyperliquid coin names, not TradingView tickers. `"BTC"` works; `"BTCUSDT"`, `"BTCUSDT.P"`, or `"BINANCE:BTCUSDT"` return HTTP `400`. Map chart tickers to coin names in the alert message, or build the JSON in Pine Script.
- Coin names are matched case-insensitively and returned as the canonical Hyperliquid name, so `"kpepe"` resolves to `kPEPE`.
- HIP-3 perpetuals use the `dex:coin` form, for example `"xyz:AAPL"`.
- Spot pairs (`"HYPE/USDC"`, `"@107"`) and outcome markets (`"#{id}"`) are rejected with HTTP `400`, because this server only routes perpetual orders.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `3000` | HTTP port |
| `WEBHOOK_SECRET` | (required) | Shared secret verified in constant time |
| `ALLOWED_IPS` | `` | Optional comma-separated IP allowlist |
| `TRUST_PROXY` | `false` | When `true`, always read the client IP from `X-Forwarded-For`. When `false`, the header is only used if the direct peer is a loopback or private address |
| `ALLOWED_COINS` | `` | Optional comma-separated coin allowlist (e.g. `BTC,ETH,SOL,xyz:AAPL`) |
| `HYPERLIQUID_PRIVATE_KEY` | `` | API wallet private key (required when `DRY_RUN=false`) |
| `HYPERLIQUID_ACCOUNT_ADDRESS` | `` | Main Hyperliquid account address when signing with an API wallet |
| `HYPERLIQUID_TESTNET` | `true` | Uses Hyperliquid testnet when `true`, mainnet when `false` |
| `DRY_RUN` | `true` | Simulates orders against live L2 order book depth without submitting orders |
| `MAX_ORDER_USD` | `500` | Per-order USD notional cap for non-reduce-only orders (`0` disables; alias: `MAX_NOTIONAL_USD`) |
| `DEDUPE_WINDOW_MS` | `60000` | Deduplication window in milliseconds (`0` disables) |
| `ALERT_LOG_PATH` | `` | Optional file path for structured JSONL alert and execution logs |
| `AUDIT_SECRET` | `` | Optional separate secret for alert history and reconciliation endpoints; defaults to `WEBHOOK_SECRET` |
| `DEFAULT_MAX_SLIPPAGE` | `0.01` | Fallback slippage fraction for market orders and closes |

See [TradingView alert notifications](#tradingview-alert-notifications-for-discord-slack-and-telegram) for the optional `NOTIFY_*` variables.

Boolean variables accept `true`, `1`, `yes`, `false`, `0`, or `no`.

## Security checklist

- **Testnet first, dry-run first**: keep `DRY_RUN=true` and `HYPERLIQUID_TESTNET=true` until you have verified every alert template and guardrail response end to end, then test live orders on testnet before mainnet.
- **Dedicated API wallet**: generate a dedicated Hyperliquid API wallet (agent wallet) for this server. Never place your main account private key on a webhook server. Set `HYPERLIQUID_ACCOUNT_ADDRESS` to the main account address the API wallet trades for.
- **Minimum permissions, no withdrawal permission**: an API wallet can sign trading actions for the account but should never be the main wallet that controls withdrawals or transfers. If you also connect centralised exchange API keys to other services, grant only the minimum permissions needed (trading only) and never enable withdrawal permission.
- **Strict IP whitelists**: terminate HTTPS in front of the server and populate `ALLOWED_IPS` with TradingView's published webhook IP addresses, or enforce them at your reverse proxy or firewall. Apply strict IP whitelists to any centralised exchange API keys used alongside Hyperliquid too.
- **Webhook secret**: use a long random `WEBHOOK_SECRET`, keep it out of source control, and rotate it if an alert message or log is exposed. Prefer HTTPS everywhere so the secret in the alert body is encrypted in transit.
- **Guardrails**: keep `ALLOWED_COINS`, `MAX_ORDER_USD`, and `DEDUPE_WINDOW_MS` enabled. Restrict trading to the markets your alerts use, cap per-order notional, and leave deduplication active to guard against webhook retries.
- **Private endpoints**: `GET /health` and `GET /metrics` are not authenticated. Do not expose them publicly through the reverse proxy.
- **Alert history**: set a separate `AUDIT_SECRET` and keep `/alerts` and `/reconciliation` on a private network or behind your own access controls. These endpoints require authentication, but `ALLOWED_IPS` applies only to `POST /webhook`, allowing operators to read history when that list contains TradingView delivery addresses. Audit logs contain account addresses, client IP addresses and order details; restrict access to the log file.

### How `ALLOWED_IPS` reads the client IP

If the direct TCP peer is a loopback or private address (for example a reverse proxy on the same host or private network), or `TRUST_PROXY=true`, the first address in `X-Forwarded-For` is used. Otherwise the direct peer address is used, so a public client cannot bypass `ALLOWED_IPS` by sending its own `X-Forwarded-For` header. Set `TRUST_PROXY=true` only when a trusted proxy on a public address forwards requests and overwrites `X-Forwarded-For`. Make sure your proxy sets `X-Forwarded-For`; if it does not, the proxy address itself is checked.

## Troubleshooting and FAQ

- **`401 Invalid webhook secret`**: check that either the `X-Webhook-Secret` header or JSON `secret` field matches `WEBHOOK_SECRET` exactly with no trailing whitespace. If the header is sent, the body `secret` is ignored.
- **`403 IP address not allowed`**: confirm `ALLOWED_IPS` contains the client IP the server sees. Check `clientIp` in the logs or `ALERT_LOG_PATH`, and see [How `ALLOWED_IPS` reads the client IP](#how-allowed_ips-reads-the-client-ip).
- **`409 Duplicate alert ignored within deduplication window`**: the same `alertId` or identical payload was received within `DEDUPE_WINDOW_MS`. Include a unique bar timestamp in `alertId`, or adjust `DEDUPE_WINDOW_MS`. Without `alertId`, two intentional identical alerts inside the window are treated as duplicates.
- **`422 COIN_NOT_ALLOWED`**: add the market symbol to `ALLOWED_COINS` or leave `ALLOWED_COINS` empty to allow all Hyperliquid perpetuals.
- **`422 MAX_NOTIONAL_EXCEEDED`**: lower the alert `size`, mark closing orders with `"reduceOnly": true`, or raise `MAX_ORDER_USD` deliberately.
- **`422 NOTIONAL_UNVERIFIED`**: the server could not find a reference price to check the notional cap, so it refused the order instead of skipping the cap. Retry later or send a limit alert with a price.
- **`422 PARTIAL_BRACKET`**: check the position and open orders on Hyperliquid before sending another alert. See [Take-profit and stop-loss bracket orders](#take-profit-and-stop-loss-bracket-orders).
- **`422 EXCHANGE_REJECTED`**: Hyperliquid accepted the request but rejected the order or cancel. The message includes the exchange reason, for example minimum order value, insufficient margin, post-only order would cross, or order not found for a cancel.
- **`400 Unknown Hyperliquid market`**: the `symbol` is not a Hyperliquid coin name. See [Symbol names](#symbol-names).
- **`400 ... is a Hyperliquid spot market`**: spot and outcome markets are not supported; use a perpetual coin name.
- **`400 Field "clientOrderId" must be 0x followed by 32 hex characters`**: generate a 128-bit hex cloid, for example with `openssl rand -hex 16` prefixed by `0x`.
- **`400 Request body too large`**: payloads above 16 KB are rejected; keep TradingView alert messages compact JSON.
- **Symbol not found on testnet**: some mainnet perpetuals are not listed on Hyperliquid testnet; check `GET /health` and start with `BTC` or `ETH` first.
- **TradingView says the webhook failed but nothing is logged**: TradingView must reach the server on port 80 or 443 over HTTPS. Check DNS, the TLS certificate, and reverse proxy routing to `/webhook`.
- **Does dry-run check my account or positions?** Only for `protect` and `set_position` alerts, which read the public positions of `HYPERLIQUID_ACCOUNT_ADDRESS` without signing or submitting anything. Dry-run simulates `market` and `limit` alerts against the public L2 order book. `close` and `cancel_cloid` alerts only resolve the market in dry-run mode.
- **Does `close` close only the size opened by the last alert?** No. Without `size`, `close` closes the entire open position for that coin. Use `"size"` for a partial close, or a reduce-only `market` alert.
- **Is leverage updated in dry-run mode?** No. `leverage` and `marginMode` are applied only when `DRY_RUN=false`, before the order is placed.
- **TradingView reports a timeout**: TradingView cancels webhook requests that take longer than three seconds. Dry-run and order requests normally finish well within that, but if the server is slow to reach Hyperliquid, check the logs. A retry of the same alert inside `DEDUPE_WINDOW_MS` is rejected with `409` rather than executed twice.
- **Does the server load `.env` automatically?** No. Export the variables first (`set -a && source .env && set +a`), or use a process manager with an environment file.
- **Where can I read more about the SDK?** See the [Hyperliquid API SDK documentation](https://docs.siebly.com/hyperliquid/), the SDK repository [sieblyio/hyperliquid-api](https://github.com/sieblyio/hyperliquid-api), and [siebly.io](https://siebly.io).

## Related tools and Siebly TypeScript SDK ecosystem

Need multi-exchange TradingView routing or AI agent / CLI tooling? See:

- [`harbourlark/tradingview-crypto-webhook`](https://github.com/harbourlark/tradingview-crypto-webhook) (multi-exchange TradingView webhook router across 10 exchanges)
- [`harbourlark/hyperliquid-api-mcp`](https://github.com/harbourlark/hyperliquid-api-mcp) (Hyperliquid MCP server for Claude, Cursor, and Windsurf)
- [`harbourlark/hyperliquid-cli`](https://github.com/harbourlark/hyperliquid-cli) (Hyperliquid terminal CLI)
- [`harbourlark/hyperliquid-live-chart`](https://github.com/harbourlark/hyperliquid-live-chart) (real-time Hyperliquid Lightweight Charts v5 viewer)

Built on the [Siebly](https://siebly.com) TypeScript crypto exchange SDK suite ([siebly.io](https://siebly.io) | [Hyperliquid API SDK documentation](https://docs.siebly.com/hyperliquid/)):

| Exchange | npm package | GitHub | SDK Docs |
| --- | --- | --- | --- |
| Hyperliquid | `@siebly/hyperliquid-api` | [sieblyio/hyperliquid-api](https://github.com/sieblyio/hyperliquid-api) | [Hyperliquid API SDK documentation](https://docs.siebly.com/hyperliquid/) |
| Binance | `binance` | [sieblyio/binance](https://github.com/sieblyio/binance) | [Binance API SDK documentation](https://docs.siebly.com/binance/) |
| Bybit | `bybit-api` | [sieblyio/bybit-api](https://github.com/sieblyio/bybit-api) | [Bybit API SDK documentation](https://docs.siebly.com/bybit/) |
| OKX | `okx-api` | [sieblyio/okx-api](https://github.com/sieblyio/okx-api) | [OKX API SDK documentation](https://docs.siebly.com/okx/) |
| Bitget | `bitget-api` | [sieblyio/bitget-api](https://github.com/sieblyio/bitget-api) | [Bitget API SDK documentation](https://docs.siebly.com/bitget/) |
| KuCoin | `kucoin-api` | [sieblyio/kucoin-api](https://github.com/sieblyio/kucoin-api) | [KuCoin API SDK documentation](https://docs.siebly.com/kucoin/) |
| Gate.io | `gateio-api` | [sieblyio/gateio-api](https://github.com/sieblyio/gateio-api) | [Gate.io API SDK documentation](https://docs.siebly.com/gateio/) |
| Coinbase | `coinbase-api` | [sieblyio/coinbase-api](https://github.com/sieblyio/coinbase-api) | [Coinbase API SDK documentation](https://docs.siebly.com/coinbase/) |
| Kraken | `@siebly/kraken-api` | [sieblyio/kraken-api](https://github.com/sieblyio/kraken-api) | [Kraken API SDK documentation](https://docs.siebly.com/kraken/) |
| HTX | `@siebly/htx-api` | [sieblyio/htx-api](https://github.com/sieblyio/htx-api) | [HTX API SDK documentation](https://docs.siebly.com/htx/) |

## Licence

MIT
