# Security Policy

## Reporting a vulnerability

If you discover a security issue in `tradingview-hyperliquid-webhook`, please open a private security advisory on GitHub or report it responsibly before disclosing details publicly.

## Operational security guidance

- Never use your main Hyperliquid account private key on a webhook server. Generate a dedicated Hyperliquid API wallet (agent wallet) with trading permissions only.
- When connecting automated bots to centralised exchange APIs alongside Hyperliquid, always enforce strict IP whitelists and grant only the minimum permissions needed for the required capabilities.
- Always run behind HTTPS (TLS) and configure `ALLOWED_IPS` or reverse-proxy firewall rules to allow only TradingView's official webhook IPs.
- Keep `DRY_RUN=true`, `HYPERLIQUID_TESTNET=true`, and a conservative `MAX_NOTIONAL_USD` limit enabled until every alert template has been verified end to end.
