# tradingview-hyperliquid-webhook

[![CI](https://github.com/harbourlark/tradingview-hyperliquid-webhook/actions/workflows/ci.yml/badge.svg)](https://github.com/harbourlark/tradingview-hyperliquid-webhook/actions/workflows/ci.yml)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Licence: MIT](https://img.shields.io/badge/Licence-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A minimal, self-hosted TypeScript webhook server that receives TradingView alert payloads and routes perpetual orders to Hyperliquid using [`@siebly/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api).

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
  |- Payload schema validation & MAX_NOTIONAL_USD guardrail
  |- Optional DRY_RUN=true simulation against live market metadata
        |
        v
@siebly/hyperliquid-api (RestClient)
  |- resolveAsset() / getAllMids()
  |- updateLeverage()
  |- submitMarketOrder() / submitLimitOrder()
  |- submitMarketClose() / cancelOrdersByClientOrderId()
        |
        v
Hyperliquid (Testnet or Mainnet)
```

## Features

- **Zero framework overhead**: built on Node.js `node:http` and strict TypeScript with [`@siebly/hyperliquid-api`](https://docs.siebly.com/hyperliquid/) as the only runtime dependency.
- **Safe defaults**: starts in `DRY_RUN=true` and `HYPERLIQUID_TESTNET=true` mode so you can verify alert routing, asset resolution, and notional checks against live market data before placing real orders.
- **Order actions**: supports `market`, `limit`, `close`, and `cancel_cloid` alerts, plus optional `leverage` and `marginMode` (`cross` or `isolated`) updates.
- **Guardrails**: constant-time shared-secret verification, optional IP allowlisting, a 16 KB body size limit, and a configurable `MAX_NOTIONAL_USD` order cap.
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

Check health (queries live Hyperliquid market count):

```bash
curl http://localhost:3000/health
```

Run the end-to-end live mainnet dry-run smoke test (no private key required):

```bash
npm run smoke
```

## Programmatic usage

You can embed the webhook server inside your own TypeScript or Node.js application:

```ts
import { createWebhookServer, loadConfig } from "tradingview-hyperliquid-webhook";

const config = loadConfig({
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET,
  DRY_RUN: "true",
  HYPERLIQUID_TESTNET: "false",
  MAX_NOTIONAL_USD: "500",
});

const server = createWebhookServer(config);
server.listen(config.port, config.host);
```

## HTTP API reference

### `GET /health`

Queries Hyperliquid `getAllMids()` via `@siebly/hyperliquid-api` to confirm upstream reachability and returns live market count.

```json
{
  "status": "ok",
  "dryRun": true,
  "ok": true,
  "network": "testnet",
  "marketsCount": 200
}
```

### `POST /webhook`

Accepts a JSON alert payload (maximum 16 KB). Authenticate by setting the `X-Webhook-Secret` HTTP header or by including `"secret"` in the JSON body.

| Status | Meaning |
| --- | --- |
| `200` | Payload validated and executed (or simulated when `DRY_RUN=true`) |
| `400` | Empty, oversized (> 16 KB), invalid JSON, or invalid payload fields |
| `401` | Missing or mismatched webhook secret |
| `403` | Client IP is not in `ALLOWED_IPS` |
| `404` | Unknown route or unsupported HTTP method |
| `500` | Execution error (for example `MAX_NOTIONAL_USD` exceeded or exchange rejection) |
| `503` | `GET /health` failed to reach Hyperliquid |

## TradingView alert JSON templates

Configure your TradingView alert webhook URL to point at `https://your-domain.example/webhook` behind TLS (Caddy, Nginx, or a cloud load balancer) and paste one of the JSON templates below into the alert message box.

Note that `side` accepts `"buy"`, `"sell"`, `"long"`, or `"short"`.

### Market entry with leverage

```json
{
  "secret": "replace-with-a-long-random-secret",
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

When triggering alerts dynamically from Pine Script, serialise the fields to valid JSON before passing the message to `alert()`:

```pinescript
payload = '{"secret":"replace-with-a-long-random-secret","action":"market","symbol":"BTC","side":"buy","size":"0.002","maxSlippage":0.01}'
alert(payload, alert.freq_once_per_bar_close)
```

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `3000` | HTTP port |
| `WEBHOOK_SECRET` | (required) | Shared secret verified in constant time |
| `ALLOWED_IPS` | `` | Optional comma-separated IP allowlist |
| `HYPERLIQUID_PRIVATE_KEY` | `` | API wallet private key (required when `DRY_RUN=false`) |
| `HYPERLIQUID_ACCOUNT_ADDRESS` | `` | Main Hyperliquid account address when signing with an API wallet |
| `HYPERLIQUID_TESTNET` | `true` | Uses Hyperliquid testnet when `true`, mainnet when `false` |
| `DRY_RUN` | `true` | Validates payload, resolves asset, and checks notional cap without submitting orders |
| `MAX_NOTIONAL_USD` | `500` | Rejects non-reduce-only orders above this USD notional (`0` disables) |
| `DEFAULT_MAX_SLIPPAGE` | `0.01` | Fallback slippage fraction for market orders and closes |

## Security checklist

- **Dedicated API wallet with minimum permissions**: generate a Hyperliquid API wallet (agent wallet) with trading permissions only. Never place your main account private key or withdrawal credentials on a webhook server. When using exchange API keys on centralised exchanges alongside Hyperliquid, always enforce strict IP whitelists and grant only the minimum permissions needed for the required capabilities.
- **Strict IP whitelisting and TLS**: terminate HTTPS in front of the server and populate `ALLOWED_IPS` with TradingView's official webhook IP addresses (or enforce them at your reverse proxy or firewall).
- **Test on testnet first**: keep `DRY_RUN=true` and `HYPERLIQUID_TESTNET=true` until you have verified every alert template end to end.
- **Keep `MAX_NOTIONAL_USD` enabled**: leave a conservative USD notional cap configured so a malformed TradingView placeholder cannot submit an oversized order.

## Troubleshooting

- **`401 Invalid webhook secret`**: check that either the `X-Webhook-Secret` header or JSON `secret` field matches `WEBHOOK_SECRET` exactly with no trailing whitespace.
- **`403 IP address not allowed`**: if running behind a reverse proxy, confirm `ALLOWED_IPS` contains the client IP seen by Node.js (or enforce IP allowlisting at the proxy layer).
- **`500 Order notional (...) exceeds MAX_NOTIONAL_USD`**: lower the alert `size`, mark closing orders with `"reduceOnly": true`, or raise `MAX_NOTIONAL_USD` deliberately.
- **`400 Request body too large`**: payloads above 16 KB are rejected; keep TradingView alert messages compact JSON.
- **Symbol not found on testnet**: some mainnet perpetuals are not listed on Hyperliquid testnet; check `GET /health` and test with `BTC` or `ETH` first.

## Related tools & Siebly TypeScript SDK ecosystem

Need multi-exchange TradingView routing or AI agent / CLI tooling? See:

- [`harbourlark/tradingview-crypto-webhook`](https://github.com/harbourlark/tradingview-crypto-webhook) (multi-exchange TradingView webhook router across 10 exchanges)
- [`harbourlark/hyperliquid-api-mcp`](https://github.com/harbourlark/hyperliquid-api-mcp) (Hyperliquid MCP server for Claude, Cursor, and Windsurf)
- [`harbourlark/hyperliquid-cli`](https://github.com/harbourlark/hyperliquid-cli) (Hyperliquid terminal CLI)
- [`harbourlark/hyperliquid-live-chart`](https://github.com/harbourlark/hyperliquid-live-chart) (real-time Hyperliquid Lightweight Charts v5 viewer)

Built on the [Siebly](https://siebly.com) TypeScript crypto exchange SDK suite ([siebly.io](https://siebly.io) | [docs.siebly.com](https://docs.siebly.com/)):

| Exchange | npm package | GitHub | Docs |
| --- | --- | --- | --- |
| Hyperliquid | `@siebly/hyperliquid-api` | [sieblyio/hyperliquid-api](https://github.com/sieblyio/hyperliquid-api) | [docs.siebly.com/hyperliquid/](https://docs.siebly.com/hyperliquid/) |
| Binance | `binance` | [tiagosiebler/binance](https://github.com/tiagosiebler/binance) | [docs.siebly.com/binance/](https://docs.siebly.com/binance/) |
| Bybit | `bybit-api` | [tiagosiebler/bybit-api](https://github.com/tiagosiebler/bybit-api) | [docs.siebly.com/bybit/](https://docs.siebly.com/bybit/) |
| OKX | `okx-api` | [tiagosiebler/okx-api](https://github.com/tiagosiebler/okx-api) | [docs.siebly.com/okx/](https://docs.siebly.com/okx/) |
| Bitget | `bitget-api` | [tiagosiebler/bitget-api](https://github.com/tiagosiebler/bitget-api) | [docs.siebly.com/bitget/](https://docs.siebly.com/bitget/) |
| KuCoin | `kucoin-api` | [tiagosiebler/kucoin-api](https://github.com/tiagosiebler/kucoin-api) | [docs.siebly.com/kucoin/](https://docs.siebly.com/kucoin/) |
| Gate.io | `gateio-api` | [tiagosiebler/gateio-api](https://github.com/tiagosiebler/gateio-api) | [docs.siebly.com/gateio/](https://docs.siebly.com/gateio/) |
| Coinbase | `coinbase-api` | [tiagosiebler/coinbase-api](https://github.com/tiagosiebler/coinbase-api) | [docs.siebly.com/coinbase/](https://docs.siebly.com/coinbase/) |
| Kraken | `@siebly/kraken-api` | [sieblyio/kraken-api](https://github.com/sieblyio/kraken-api) | [docs.siebly.com/kraken/](https://docs.siebly.com/kraken/) |
| HTX | `@siebly/htx-api` | [sieblyio/htx-api](https://github.com/sieblyio/htx-api) | [docs.siebly.com/htx/](https://docs.siebly.com/htx/) |

## Licence

MIT
