# tradingview-hyperliquid-webhook

A minimal, self-hosted TypeScript webhook server that receives TradingView alert payloads and routes perpetual orders to Hyperliquid using [`@siebly/hyperliquid-api`](https://github.com/sieblyio/hyperliquid-api).

## Features

- **Zero framework overhead**: built on Node.js `node:http` and strict TypeScript with `@siebly/hyperliquid-api` as the only runtime dependency.
- **Safe defaults**: starts in `DRY_RUN=true` and `HYPERLIQUID_TESTNET=true` mode so you can verify alert routing and symbol resolution against live market data before placing real orders.
- **Order actions**: supports `market`, `limit`, `close`, and `cancel_cloid` alerts, plus optional `leverage` and `marginMode` (`cross` or `isolated`) updates.
- **Guardrails**: constant-time shared-secret verification, optional IP allowlisting, and a configurable `MAX_NOTIONAL_USD` order cap.

## Install from npm

Run it straight away with `npx`:

```bash
WEBHOOK_SECRET=change-me-to-a-long-random-string npx tradingview-hyperliquid-webhook
```

Or install it globally to get the `tradingview-hyperliquid-webhook` command:

```bash
npm install -g tradingview-hyperliquid-webhook
WEBHOOK_SECRET=change-me-to-a-long-random-string tradingview-hyperliquid-webhook
```

## Quick start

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

## TradingView alert JSON examples

Configure your TradingView alert webhook URL to point at `https://your-domain.example/webhook` (behind TLS, e.g. Caddy or Nginx) and paste one of the JSON templates below into the alert message box.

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

You can also pass the secret via the `X-Webhook-Secret` HTTP header instead of inside the JSON body.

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

- **Minimum permissions**: generate a dedicated Hyperliquid API wallet (agent wallet) with trading permissions only; never use your main withdrawal key on a webhook server.
- **Strict IP whitelisting**: put the server behind HTTPS and populate `ALLOWED_IPS` with TradingView's official webhook IP addresses (or enforce them at your reverse proxy or firewall).
- **Test on testnet first**: keep `DRY_RUN=true` and `HYPERLIQUID_TESTNET=true` until you have verified every alert template end to end.

## Links

- Hyperliquid TypeScript SDK: [@siebly/hyperliquid-api on GitHub](https://github.com/sieblyio/hyperliquid-api)
- SDK overview: [siebly.io/sdk/hyperliquid/javascript](https://siebly.io/sdk/hyperliquid/javascript)
- Documentation: [docs.siebly.com/hyperliquid/](https://docs.siebly.com/hyperliquid/)

## Licence

MIT
