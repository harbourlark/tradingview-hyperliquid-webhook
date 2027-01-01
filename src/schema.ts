import type { OrderSide } from "@siebly/hyperliquid-api";
import { parseSignedDecimal } from "./position.js";

export interface BaseWebhookPayload {
  secret?: string;
  alertId?: string;
  symbol: string;
  clientOrderId?: string;
}

export interface ProtectiveExitFields {
  takeProfit?: string;
  stopLoss?: string;
  takeProfitPercent?: number;
  stopLossPercent?: number;
}

export interface MarketOrderPayload extends BaseWebhookPayload, ProtectiveExitFields {
  action: "market";
  side: OrderSide;
  size: string;
  reduceOnly?: boolean;
  maxSlippage?: number;
  leverage?: number;
  marginMode?: "cross" | "isolated";
}

export interface LimitOrderPayload extends BaseWebhookPayload, ProtectiveExitFields {
  action: "limit";
  side: OrderSide;
  size: string;
  price: string;
  postOnly?: boolean;
  reduceOnly?: boolean;
  timeInForce?: "GTC" | "IOC";
  leverage?: number;
  marginMode?: "cross" | "isolated";
}

export interface ClosePositionPayload extends BaseWebhookPayload {
  action: "close";
  size?: string;
  maxSlippage?: number;
}

export interface CancelByCloidPayload extends BaseWebhookPayload {
  action: "cancel_cloid";
  clientOrderId: string;
}

export interface ProtectPositionPayload extends BaseWebhookPayload, ProtectiveExitFields {
  action: "protect";
  size?: string;
}

export interface SetPositionPayload extends BaseWebhookPayload, ProtectiveExitFields {
  action: "set_position";
  targetSize?: string;
  targetNotionalUsd?: string;
  targetEquityPercent?: string;
  tolerancePercent?: number;
  cancelOpenOrders?: boolean;
  maxSlippage?: number;
  leverage?: number;
  marginMode?: "cross" | "isolated";
}

export type WebhookPayload =
  | SetPositionPayload
  | MarketOrderPayload
  | LimitOrderPayload
  | ClosePositionPayload
  | CancelByCloidPayload
  | ProtectPositionPayload;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePositiveDecimalString(value: unknown, field: string): string {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return String(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n > 0) return value.trim();
  }
  throw new Error(`Field "${field}" must be a positive number.`);
}

function parseOptionalPositiveNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  throw new Error(`Field "${field}" must be a positive number.`);
}

function parseOptionalMaxSlippage(value: unknown): number | undefined {
  const slippage = parseOptionalPositiveNumber(value, "maxSlippage");
  if (slippage !== undefined && slippage >= 1) {
    throw new Error('Field "maxSlippage" must be a fraction below 1 (for example 0.01 for 1%).');
  }
  return slippage;
}

function parseOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  throw new Error(`Field "${field}" must be a boolean.`);
}

function parseOptionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  throw new Error(`Field "${field}" must be a non-empty string.`);
}

const CLOID_PATTERN = /^0x[0-9a-fA-F]{32}$/;

function parseSide(value: unknown): OrderSide {
  if (typeof value === "string") {
    const s = value.trim().toLowerCase();
    if (s === "buy" || s === "long") return "buy";
    if (s === "sell" || s === "short") return "sell";
  }
  throw new Error('Field "side" must be "buy", "sell", "long", or "short".');
}

function parseMarginMode(value: unknown): "cross" | "isolated" | undefined {
  if (value === undefined) return undefined;
  if (value === "cross" || value === "isolated") return value;
  throw new Error('Field "marginMode" must be "cross" or "isolated".');
}

function parseProtectiveExits(raw: Record<string, unknown>): ProtectiveExitFields {
  const result: ProtectiveExitFields = {};
  for (const field of ["takeProfit", "stopLoss"] as const) {
    const percentField = field === "takeProfit" ? "takeProfitPercent" : "stopLossPercent";
    if (raw[field] !== undefined && raw[percentField] !== undefined) {
      throw new Error(`Use either "${field}" or "${percentField}", not both.`);
    }
    if (raw[field] !== undefined) {
      result[field] = parsePositiveDecimalString(raw[field], field);
    }
    if (raw[percentField] !== undefined) {
      result[percentField] = Number(parsePositiveDecimalString(raw[percentField], percentField));
    }
  }
  return result;
}

export function parseWebhookPayload(raw: unknown): WebhookPayload {
  if (!isRecord(raw)) {
    throw new Error("Webhook body must be a JSON object.");
  }

  const secret = typeof raw.secret === "string" ? raw.secret : undefined;
  const alertId = parseOptionalNonEmptyString(raw.alertId, "alertId");
  const symbol = typeof raw.symbol === "string" ? raw.symbol.trim().toUpperCase() : "";
  if (!symbol) {
    throw new Error('Field "symbol" is required (e.g. "BTC", "ETH", "SOL").');
  }

  const clientOrderId =
    typeof raw.clientOrderId === "string" && raw.clientOrderId.trim().length > 0
      ? raw.clientOrderId.trim()
      : undefined;
  if (clientOrderId !== undefined && !CLOID_PATTERN.test(clientOrderId)) {
    throw new Error('Field "clientOrderId" must be 0x followed by 32 hex characters (128 bits).');
  }

  const action = typeof raw.action === "string" ? raw.action.trim().toLowerCase() : "";
  const protectiveExits = parseProtectiveExits(raw);
  if (Object.keys(protectiveExits).length > 0) {
    if (action !== "market" && action !== "limit" && action !== "protect" && action !== "set_position") {
      throw new Error("Take-profit and stop-loss fields are only supported for market, limit, and protect alerts.");
    }
    if ((action === "market" || action === "limit") && raw.reduceOnly === true) {
      throw new Error("Take-profit and stop-loss fields cannot be attached to a reduce-only order.");
    }
  }

  const targetFields = ["targetSize", "targetNotionalUsd", "targetEquityPercent"] as const;
  if (action !== "set_position") {
    for (const field of [...targetFields, "tolerancePercent", "cancelOpenOrders"]) {
      if (raw[field] !== undefined) {
        throw new Error(`Field "${field}" is only supported for set_position alerts.`);
      }
    }
  }

  switch (action) {
    case "set_position": {
      const supplied = targetFields.filter((field) => raw[field] !== undefined);
      if (supplied.length !== 1) {
        throw new Error('Action "set_position" requires exactly one of targetSize, targetNotionalUsd, or targetEquityPercent.');
      }
      for (const field of ["size", "side", "reduceOnly", "price", "postOnly", "timeInForce"]) {
        if (raw[field] !== undefined) {
          throw new Error(`Field "${field}" is not supported for set_position alerts.`);
        }
      }
      if (raw.clientOrderId !== undefined && clientOrderId === undefined) {
        throw new Error('Field "clientOrderId" must be 0x followed by 32 hex characters (128 bits).');
      }
      const field = supplied[0];
      if (!field) throw new Error("A target position is required.");
      const target = parseSignedDecimal(raw[field], field);
      const protection = parseProtectiveExits(raw);
      if (target === "0" && Object.keys(protection).length > 0) {
        throw new Error("A zero target cannot have take-profit or stop-loss orders.");
      }
      let tolerancePercent: number | undefined;
      if (raw.tolerancePercent !== undefined) {
        const v = raw.tolerancePercent;
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v >= 100) {
          throw new Error('Field "tolerancePercent" must be a number from 0 up to, but not including, 100.');
        }
        tolerancePercent = v;
      }
      const leverage = parseOptionalPositiveNumber(raw.leverage, "leverage");
      if (leverage !== undefined && !Number.isSafeInteger(leverage)) {
        throw new Error('Field "leverage" must be a positive integer for set_position alerts.');
      }
      const marginMode = parseMarginMode(raw.marginMode);
      if (marginMode !== undefined && leverage === undefined) {
        throw new Error('Field "marginMode" requires "leverage" for set_position alerts.');
      }
      return {
        action: "set_position",
        secret,
        alertId,
        symbol,
        clientOrderId,
        [field]: target,
        tolerancePercent,
        cancelOpenOrders: parseOptionalBoolean(raw.cancelOpenOrders, "cancelOpenOrders"),
        maxSlippage: parseOptionalMaxSlippage(raw.maxSlippage),
        leverage,
        marginMode,
        ...protection,
      };
    }

    case "market":
      return {
        action: "market",
        secret,
        alertId,
        symbol,
        side: parseSide(raw.side),
        size: parsePositiveDecimalString(raw.size, "size"),
        reduceOnly: parseOptionalBoolean(raw.reduceOnly, "reduceOnly"),
        maxSlippage: parseOptionalMaxSlippage(raw.maxSlippage),
        leverage: parseOptionalPositiveNumber(raw.leverage, "leverage"),
        marginMode: parseMarginMode(raw.marginMode),
        clientOrderId,
        ...protectiveExits,
      };

    case "limit": {
      const tif = raw.timeInForce;
      if (tif !== undefined && tif !== "GTC" && tif !== "IOC") {
        throw new Error('Field "timeInForce" must be "GTC" or "IOC".');
      }
      return {
        action: "limit",
        secret,
        alertId,
        symbol,
        side: parseSide(raw.side),
        size: parsePositiveDecimalString(raw.size, "size"),
        price: parsePositiveDecimalString(raw.price, "price"),
        postOnly: parseOptionalBoolean(raw.postOnly, "postOnly"),
        reduceOnly: parseOptionalBoolean(raw.reduceOnly, "reduceOnly"),
        timeInForce: tif,
        leverage: parseOptionalPositiveNumber(raw.leverage, "leverage"),
        marginMode: parseMarginMode(raw.marginMode),
        clientOrderId,
        ...protectiveExits,
      };
    }

    case "close":
      return {
        action: "close",
        secret,
        alertId,
        symbol,
        size: raw.size !== undefined ? parsePositiveDecimalString(raw.size, "size") : undefined,
        maxSlippage: parseOptionalMaxSlippage(raw.maxSlippage),
        clientOrderId,
      };

    case "protect":
      if (Object.keys(protectiveExits).length === 0) {
        throw new Error('Action "protect" requires takeProfit, stopLoss, takeProfitPercent, or stopLossPercent.');
      }
      if (raw.side !== undefined) {
        throw new Error('Action "protect" infers the side from the open position; omit "side".');
      }
      return {
        action: "protect",
        secret,
        alertId,
        symbol,
        size: raw.size !== undefined ? parsePositiveDecimalString(raw.size, "size") : undefined,
        clientOrderId,
        ...protectiveExits,
      };

    case "cancel_cloid":
      if (!clientOrderId) {
        throw new Error('Field "clientOrderId" is required for action "cancel_cloid".');
      }
      return {
        action: "cancel_cloid",
        secret,
        alertId,
        symbol,
        clientOrderId,
      };

    default:
      throw new Error('Field "action" must be "market", "limit", "close", "protect", "set_position", or "cancel_cloid".');
  }
}
