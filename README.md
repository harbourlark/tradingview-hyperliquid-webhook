# tradingview-hyperliquid-webhook

[![CI](https://github.com/harbourlark/tradingview-hyperliquid-webhook/actions/workflows/ci.yml/badge.svg)](https://github.com/harbourlark/tradingview-hyperliquid-webhook/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/tradingview-hyperliquid-webhook.svg)](https://www.npmjs.com/package/tradingview-hyperliquid-webhook)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Licence: MIT](https://img.shields.io/badge/Licence-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A self-hosted TypeScript webhook server that receives TradingView alert payloads and routes perpetual orders to Hyperliquid using [`@siebly/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api).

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
- **Observability and audit logging**: `GET /metrics` exposes server mode, uptime, active deduplication keys, and alert outcome counters; optional `ALERT_LOG_PATH` appends structured JSONL execution and rejection records.
- **Order actions**: supports `market`, `limit`, `close`, and `cancel_cloid` alerts, plus optional `leverage` and `marginMode` (`cross` or `isolated`) updates.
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

Run the unit suite and the live mainnet dry-run smoke check (no private key required):

```bash
npm test
npm run smoke
```

## Example output (Hyperliquid mainnet dry-run)

With `DRY_RUN=true`, `HYPERLIQUID_TESTNET=false`, `ALLOWED_COINS=BTC,ETH`, `MAX_ORDER_USD=500`, and `DEDUPE_WINDOW_MS=60000`:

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
    "midPrice": "45020",
    "estimatedNotionalUsd": 225.13,
    "orderBookSimulation": {
      "bestBid": 45015,
      "bestAsk": 45025,
      "midPrice": 45020,
      "spreadUsd": 10,
      "spreadBps": 2.22,
      "vwapFillPrice": 45025,
      "estimatedSlippageBps": 1.11,
      "estimatedNotionalUsd": 225.13,
      "filledSize": 0.005,
      "unfilledSize": 0,
      "levelsConsumed": 1,
      "bookDepthComplete": true,
      "bookTime": 1797863450742
    }
  }
}
```

Resending the same `alertId` within `DEDUPE_WINDOW_MS` returns HTTP `409`:

```json
{
  "ok": false,
  "duplicate": true,
  "dedupeKey": "id:tv-btc-breakout-001",
  "retryAfterMs": 58718,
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

Queries Hyperliquid `getAllMids()` via `@siebly/hyperliquid-api` to confirm upstream reachability and returns live market count, version, uptime, and alert counters.

```json
{
  "status": "ok",
  "version": "1.1.0",
  "dryRun": true,
  "uptimeSec": 12,
  "counts": {
    "received": 5,
    "executed": 2,
    "dryRunExecuted": 2,
    "duplicateRejected": 1,
    "guardrailRejected": 2,
    "authRejected": 0,
    "invalidPayload": 0,
    "failed": 0
  },
  "ok": true,
  "network": "mainnet",
  "marketsCount": 1466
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
  "startedAt": "2026-12-21T14:30:48.695Z",
  "uptimeSec": 3,
  "dedupeWindowMs": 60000,
  "activeDedupeKeys": 2,
  "allowedCoins": ["BTC", "ETH"],
  "maxNotionalUsd": 500,
  "alertLogEnabled": true,
  "counts": {
    "received": 5,
    "executed": 2,
    "dryRunExecuted": 2,
    "duplicateRejected": 1,
    "guardrailRejected": 2,
    "authRejected": 0,
    "invalidPayload": 0,
    "failed": 0
  }
}
```

### `POST /webhook`

Accepts a JSON alert payload (maximum 16 KB). Authenticate by setting the `X-Webhook-Secret` HTTP header or by including `"secret"` in the JSON body.

| Status | Meaning |
| --- | --- |
| `200` | Payload validated and executed (or simulated against live L2 order book when `DRY_RUN=true`) |
| `400` | Empty, oversized (> 16 KB), invalid JSON, or invalid payload fields |
| `401` | Missing or mismatched webhook secret |
| `403` | Client IP is not in `ALLOWED_IPS` |
| `404` | Unknown route or unsupported HTTP method |
| `409` | Duplicate alert ignored within `DEDUPE_WINDOW_MS` |
| `422` | Rejected by pre-trade guardrail (`COIN_NOT_ALLOWED` or `MAX_NOTIONAL_EXCEEDED`) |
| `500` | Upstream execution error or exchange rejection |
| `503` | `GET /health` failed to reach Hyperliquid |

## TradingView alert JSON templates

Configure your TradingView alert webhook URL to point at `https://your-domain.example/webhook` behind TLS (Caddy, Nginx, or a cloud load balancer) and paste one of the JSON templates below into the alert message box.

Note that `side` accepts `"buy"`, `"sell"`, `"long"`, or `"short"`. Include an optional `alertId` (such as TradingView's bar timestamp) for explicit idempotency.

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

### Market close position

```json
{
  "secret": "replace-with-a-long-random-secret",
  "alertId": "btc-close-{{time}}",
  "action": "close",
  "symbol": "BTC"
}
```

### Cancel by client order ID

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

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `3000` | HTTP port |
| `WEBHOOK_SECRET` | (required) | Shared secret verified in constant time |
| `ALLOWED_IPS` | `` | Optional comma-separated IP allowlist |
| `ALLOWED_COINS` | `` | Optional comma-separated coin allowlist (e.g. `BTC,ETH,SOL`) |
| `HYPERLIQUID_PRIVATE_KEY` | `` | API wallet private key (required when `DRY_RUN=false`) |
| `HYPERLIQUID_ACCOUNT_ADDRESS` | `` | Main Hyperliquid account address when signing with an API wallet |
| `HYPERLIQUID_TESTNET` | `true` | Uses Hyperliquid testnet when `true`, mainnet when `false` |
| `DRY_RUN` | `true` | Simulates orders against live L2 order book depth without submitting orders |
| `MAX_ORDER_USD` | `500` | Per-order USD notional cap for non-reduce-only orders (`0` disables; alias: `MAX_NOTIONAL_USD`) |
| `DEDUPE_WINDOW_MS` | `60000` | Deduplication window in milliseconds (`0` disables) |
| `ALERT_LOG_PATH` | `` | Optional file path for structured JSONL alert and execution logs |
| `DEFAULT_MAX_SLIPPAGE` | `0.01` | Fallback slippage fraction for market orders and closes |

## Security checklist

- **Dedicated API wallet with minimum permissions**: generate a Hyperliquid API wallet (agent wallet) with trading permissions only. Never place your main account private key or withdrawal credentials on a webhook server. When using exchange API keys on centralised exchanges alongside Hyperliquid, always enforce strict IP whitelists and grant only the minimum permissions needed for the required capabilities.
- **Strict IP whitelisting and TLS**: terminate HTTPS in front of the server and populate `ALLOWED_IPS` with TradingView's published webhook IP addresses (or enforce them at your reverse proxy or firewall).
- **Start on testnet with dry-run enabled**: keep `DRY_RUN=true` and `HYPERLIQUID_TESTNET=true` until you have verified every alert template and guardrail response end to end.
- **Keep `ALLOWED_COINS`, `MAX_ORDER_USD`, and `DEDUPE_WINDOW_MS` enabled**: restrict trading to the exact markets your strategy uses, cap per-order notional, and leave deduplication active to guard against webhook retries.

## Troubleshooting

- **`401 Invalid webhook secret`**: check that either the `X-Webhook-Secret` header or JSON `secret` field matches `WEBHOOK_SECRET` exactly with no trailing whitespace.
- **`403 IP address not allowed`**: if running behind a reverse proxy, confirm `ALLOWED_IPS` contains the client IP seen by Node.js (or enforce IP allowlisting at the proxy layer).
- **`409 Duplicate alert ignored within deduplication window`**: the same `alertId` or identical payload was received within `DEDUPE_WINDOW_MS`. Include a unique bar timestamp in `alertId` or customise `DEDUPE_WINDOW_MS`.
- **`422 COIN_NOT_ALLOWED`**: add the market symbol to `ALLOWED_COINS` or leave `ALLOWED_COINS` empty to allow all Hyperliquid perpetuals.
- **`422 MAX_NOTIONAL_EXCEEDED`**: lower the alert `size`, mark closing orders with `"reduceOnly": true`, or raise `MAX_ORDER_USD` deliberately.
- **`400 Request body too large`**: payloads above 16 KB are rejected; keep TradingView alert messages compact JSON.
- **Symbol not found on testnet**: some mainnet perpetuals are not listed on Hyperliquid testnet; check `GET /health` and start with `BTC` or `ETH` first.

## Related tools & Siebly TypeScript SDK ecosystem

Need multi-exchange TradingView routing or AI agent / CLI tooling? See:

- [`harbourlark/tradingview-crypto-webhook`](https://github.com/harbourlark/tradingview-crypto-webhook) (multi-exchange TradingView webhook router across 10 exchanges)
- [`harbourlark/hyperliquid-api-mcp`](https://github.com/harbourlark/hyperliquid-api-mcp) (Hyperliquid MCP server for Claude, Cursor, and Windsurf)
- [`harbourlark/hyperliquid-cli`](https://github.com/harbourlark/hyperliquid-cli) (Hyperliquid terminal CLI)
- [`harbourlark/hyperliquid-live-chart`](https://github.com/harbourlark/hyperliquid-live-chart) (real-time Hyperliquid Lightweight Charts v5 viewer)

Built on the [Siebly](https://siebly.com) TypeScript crypto exchange SDK suite ([siebly.io](https://siebly.io) | [Hyperliquid API SDK documentation](https://docs.siebly.com/hyperliquid/)):

| Exchange | npm package | GitHub | SDK Docs |
| --- | --- | --- | --- |
| Hyperliquid | `@siebly/hyperliquid-api` | [sieblyio/hyperliquid-api](https://github.com/sieblyio/hyperliquid-api) | [Hyperliquid API SDK documentation](https://docs.siebly.com/hyperliquid/) |
| Binance | `binance` | [tiagosiebler/binance](https://github.com/tiagosiebler/binance) | [Binance API SDK documentation](https://docs.siebly.com/binance/) |
| Bybit | `bybit-api` | [tiagosiebler/bybit-api](https://github.com/tiagosiebler/bybit-api) | [Bybit API SDK documentation](https://docs.siebly.com/bybit/) |
| OKX | `okx-api` | [tiagosiebler/okx-api](https://github.com/tiagosiebler/okx-api) | [OKX API SDK documentation](https://docs.siebly.com/okx/) |
| Bitget | `bitget-api` | [tiagosiebler/bitget-api](https://github.com/tiagosiebler/bitget-api) | [Bitget API SDK documentation](https://docs.siebly.com/bitget/) |
| KuCoin | `kucoin-api` | [tiagosiebler/kucoin-api](https://github.com/tiagosiebler/kucoin-api) | [KuCoin API SDK documentation](https://docs.siebly.com/kucoin/) |
| Gate.io | `gateio-api` | [tiagosiebler/gateio-api](https://github.com/tiagosiebler/gateio-api) | [Gate.io API SDK documentation](https://docs.siebly.com/gateio/) |
| Coinbase | `coinbase-api` | [tiagosiebler/coinbase-api](https://github.com/tiagosiebler/coinbase-api) | [Coinbase API SDK documentation](https://docs.siebly.com/coinbase/) |
| Kraken | `@siebly/kraken-api` | [sieblyio/kraken-api](https://github.com/sieblyio/kraken-api) | [Kraken API SDK documentation](https://docs.siebly.com/kraken/) |
| HTX | `@siebly/htx-api` | [sieblyio/htx-api](https://github.com/sieblyio/htx-api) | [HTX API SDK documentation](https://docs.siebly.com/htx/) |

## Licence

MIT
