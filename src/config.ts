import { loadNotificationConfig, type NotificationConfig } from "./notifications.js";

export interface ServerConfig {
  notifications?: NotificationConfig;
  host: string;
  port: number;
  webhookSecret: string;
  allowedIps: string[];
  trustProxy: boolean;
  allowedCoins: string[];
  privateKey?: string;
  accountAddress?: string;
  testnet: boolean;
  dryRun: boolean;
  maxNotionalUsd: number;
  defaultMaxSlippage: number;
  dedupeWindowMs: number;
  alertLogPath?: string;
  auditSecret?: string;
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

function parseCsvList(value: string | undefined, uppercase = false): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => (uppercase ? item.trim().toUpperCase() : item.trim()))
    .filter((item) => item.length > 0);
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

  const maxOrderRaw = env.MAX_ORDER_USD?.trim() ? env.MAX_ORDER_USD : env.MAX_NOTIONAL_USD;
  const maxOrderName = env.MAX_ORDER_USD?.trim() ? "MAX_ORDER_USD" : "MAX_NOTIONAL_USD";

  const notifications = loadNotificationConfig(env);

  return {
    ...(notifications ? { notifications } : {}),
    host: env.HOST?.trim() || "0.0.0.0",
    port: parseNumber(env.PORT, 3000, "PORT"),
    webhookSecret,
    allowedIps: parseCsvList(env.ALLOWED_IPS),
    trustProxy: parseBool(env.TRUST_PROXY, false),
    allowedCoins: parseCsvList(env.ALLOWED_COINS, true),
    privateKey,
    accountAddress,
    testnet,
    dryRun,
    maxNotionalUsd: parseNumber(maxOrderRaw, 500, maxOrderName),
    defaultMaxSlippage: parseNumber(env.DEFAULT_MAX_SLIPPAGE, 0.01, "DEFAULT_MAX_SLIPPAGE"),
    dedupeWindowMs: parseNumber(env.DEDUPE_WINDOW_MS, 60_000, "DEDUPE_WINDOW_MS"),
    alertLogPath: env.ALERT_LOG_PATH?.trim() || undefined,
    auditSecret: env.AUDIT_SECRET?.trim() || undefined,
  };
}
