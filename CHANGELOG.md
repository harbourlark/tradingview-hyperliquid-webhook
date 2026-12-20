# Changelog

## 0.1.0

- Initial release of `tradingview-hyperliquid-webhook`: zero-framework Node.js webhook server routing TradingView `market`, `limit`, `close`, and `cancel_cloid` alerts to Hyperliquid via `@siebly/hyperliquid-api`.
- Added constant-time `WEBHOOK_SECRET` authentication (`X-Webhook-Secret` header or JSON body), optional `ALLOWED_IPS` filtering, `DRY_RUN` / `HYPERLIQUID_TESTNET` safe defaults, and `MAX_NOTIONAL_USD` guardrail.
- Added live mainnet dry-run smoke test (`npm run smoke`), full HTTP API and Pine Script reference docs, and `SECURITY.md` / `CONTRIBUTING.md`.
