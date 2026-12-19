export interface ServerConfig {
  host: string;
  port: number;
  webhookSecret: string;
  allowedIps: string[];
  privateKey?: string;
  accountAddress?: string;
  testnet: boolean;
  dryRun: boolean;
  maxNotionalUsd: number;
  defaultMaxSlippage: number;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalised = value.trim().toLowerCase();
  if (normalised === "true" || normalised === "1" || normalised === "yes") return true;
  if (normalised === "false" || normalised === "0" || normalised === "no") return false;
  throw new Error(`Invalid boolean value: "${value}"`);
}

function parseNumber(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid numeric value for ${name}: "${value}"`);
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const webhookSecret = (env.WEBHOOK_SECRET ?? "").trim();
  if (!webhookSecret) {
    throw new Error("WEBHOOK_SECRET is required.");
  }

  const dryRun = parseBool(env.DRY_RUN, true);
  const testnet = parseBool(env.HYPERLIQUID_TESTNET, true);
  const privateKey = env.HYPERLIQUID_PRIVATE_KEY?.trim() || undefined;
  const accountAddress = env.HYPERLIQUID_ACCOUNT_ADDRESS?.trim() || undefined;

  if (!dryRun && !privateKey) {
    throw new Error("HYPERLIQUID_PRIVATE_KEY is required when DRY_RUN=false.");
  }

  const allowedIps = (env.ALLOWED_IPS ?? "")
    .split(",")
    .map((ip) => ip.trim())
    .filter((ip) => ip.length > 0);

  return {
    host: env.HOST?.trim() || "0.0.0.0",
    port: parseNumber(env.PORT, 3000, "PORT"),
    webhookSecret,
    allowedIps,
    privateKey,
    accountAddress,
    testnet,
    dryRun,
    maxNotionalUsd: parseNumber(env.MAX_NOTIONAL_USD, 500, "MAX_NOTIONAL_USD"),
    defaultMaxSlippage: parseNumber(env.DEFAULT_MAX_SLIPPAGE, 0.01, "DEFAULT_MAX_SLIPPAGE"),
  };
}
