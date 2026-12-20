#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { createWebhookServer } from "./server.js";

export { loadConfig, type ServerConfig } from "./config.js";
export { HyperliquidWebhookExecutor, type ExecutionResult } from "./executor.js";
export { parseWebhookPayload, type WebhookPayload } from "./schema.js";
export { createWebhookServer } from "./server.js";

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const config = loadConfig();
  const server = createWebhookServer(config);

  server.listen(config.port, config.host, () => {
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        event: "server_started",
        host: config.host,
        port: config.port,
        testnet: config.testnet,
        dryRun: config.dryRun,
        maxNotionalUsd: config.maxNotionalUsd,
        ipAllowlistEnabled: config.allowedIps.length > 0,
      }),
    );
  });

  const shutdown = (signal: string) => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), event: "server_stopping", signal }));
    server.close(() => process.exit(0));
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
