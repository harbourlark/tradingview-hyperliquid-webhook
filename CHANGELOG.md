# Changelog

## Unreleased

- Added optional Discord, Slack, Telegram and signed webhook notifications for TradingView alerts, with retries, delivery status through `GET /notifications` and manual retries of failed deliveries.

- Added authenticated `GET /alerts`, `GET /alerts/:id/reconciliation` and `GET /reconciliation` endpoints for filtering alert history, matching live alerts to Hyperliquid orders and fills, and exporting CSV. Added optional `AUDIT_SECRET` and `examples/reconciliation.mjs`.

- Added `set_position` alerts for TradingView strategies, targeting a signed coin quantity, USD notional or percentage of account value on default and HIP-3 perpetuals. Supports adjustment tolerance, two-step reversals, optional cancellation of existing orders and protective exits for the resulting position.
- Live alerts on the same executor now run sequentially. Added `examples/target-position-dry-run.mjs`.

- Added fixed-price and percentage-based take-profit and stop-loss exits for `market` and `limit` alerts, submitted as one `normalTpsl` request, with dry-run previews and audit logging.
- Added the `protect` action to place reduce-only take-profit and stop-loss orders for an existing perpetual position, including HIP-3 markets.
- Added `PARTIAL_BRACKET` responses and partial-fill warnings, plus `examples/bracket-dry-run.mjs`.

## 1.1.0

- Added duplicate-alert idempotency and deduplication (`DEDUPE_WINDOW_MS`, default `60000` ms) keyed by optional `alertId` or canonical SHA-256 payload hash, returning HTTP `409` on duplicates.
- Added `ALLOWED_COINS` allowlist and `MAX_ORDER_USD` alias for per-order USD notional caps, returning HTTP `422` with machine-readable guardrail codes (`COIN_NOT_ALLOWED`, `MAX_NOTIONAL_EXCEEDED`).
- Added live L2 order book dry-run simulation via `RestClient.getOrderBook()` in `@siebly/hyperliquid-api`, reporting VWAP fill price, best bid and ask, spread in bps, estimated slippage in bps, notional value, levels consumed, and limit cross-book checks.
- Added `GET /metrics` endpoint, enriched `GET /health` with version, uptime, and outcome counters, and added optional structured JSONL audit logging via `ALERT_LOG_PATH`.
- Added unit test suite (`npm test`) covering configuration, schema parsing, deduplication, L2 order book simulation, guardrails, metrics, and JSONL logging.

## 0.1.0

- Initial release of `tradingview-hyperliquid-webhook`: zero-framework Node.js webhook server routing TradingView `market`, `limit`, `close`, and `cancel_cloid` alerts to Hyperliquid via `@siebly/hyperliquid-api`.
- Added constant-time `WEBHOOK_SECRET` authentication (`X-Webhook-Secret` header or JSON body), optional `ALLOWED_IPS` filtering, `DRY_RUN` / `HYPERLIQUID_TESTNET` safe defaults, and `MAX_NOTIONAL_USD` guardrail.
- Added live mainnet dry-run smoke check (`npm run smoke`), full HTTP API and Pine Script reference docs, and `SECURITY.md` / `CONTRIBUTING.md`.
