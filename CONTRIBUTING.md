# Contributing

Contributions and bug reports are welcome.

## Local development

```bash
npm install
npm run typecheck
npm run build
npm run smoke
```

## Guidelines

- Keep runtime dependencies minimal (`@siebly/hyperliquid-api` only) and reuse its exported TypeScript types.
- Preserve safe defaults (`DRY_RUN=true`, `HYPERLIQUID_TESTNET=true`, constant-time secret verification, and `MAX_NOTIONAL_USD` checks).
- Run `npm run typecheck && npm run build && npm run smoke` before opening a pull request.
