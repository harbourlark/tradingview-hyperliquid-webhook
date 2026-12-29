import { createHash, randomBytes } from "node:crypto";
import type {
  OrderSide,
  OrderWireInput,
  ResolvedAsset,
  SubmitOrderRequest,
} from "@siebly/hyperliquid-api";
import type { LimitOrderPayload, MarketOrderPayload, ProtectiveExitFields } from "./schema.js";

const EXIT_SLIPPAGE = 0.1;

export class BracketInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BracketInputError";
  }
}

export interface ProtectiveExit {
  type: "takeProfit" | "stopLoss";
  side: OrderSide;
  size: string;
  triggerPrice: string;
  limitPrice: string;
  clientOrderId: string;
}

export interface ProtectiveExitPlan {
  grouping: SubmitOrderRequest["grouping"];
  referencePrice: string;
  entryPrice?: string;
  size: string;
  exits: ProtectiveExit[];
}

export interface PreparedBrackets {
  plan: ProtectiveExitPlan;
  request: SubmitOrderRequest;
}

export function hasProtectiveExits(payload: ProtectiveExitFields): boolean {
  return (
    payload.takeProfit !== undefined ||
    payload.stopLoss !== undefined ||
    payload.takeProfitPercent !== undefined ||
    payload.stopLossPercent !== undefined
  );
}

function numberToDecimal(value: number): string {
  const text = String(value);
  if (!text.includes("e")) return text;
  if (value < 1) return value.toFixed(100);
  return BigInt(value).toString();
}

export function normaliseDecimal(value: string, field: string): string {
  let text = value.trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) {
    throw new BracketInputError(`Field "${field}" must be a positive decimal number.`);
  }
  if (/e/i.test(text)) {
    const n = Number(text);
    if (!Number.isFinite(n)) throw new BracketInputError(`Field "${field}" is too large.`);
    text = numberToDecimal(n);
  }
  const [whole = "", fraction = ""] = text.split(".");
  const integer = whole.replace(/^0+/, "") || "0";
  const decimals = fraction.replace(/0+$/, "");
  const result = decimals ? `${integer}.${decimals}` : integer;
  if (result === "0" || !Number.isFinite(Number(result))) {
    throw new BracketInputError(`Field "${field}" must be a positive decimal number.`);
  }
  return result;
}

function sizeDecimals(asset: ResolvedAsset): number {
  const digits = asset.szDecimals;
  if (digits === undefined || !Number.isInteger(digits) || digits < 0 || digits > 6) {
    throw new BracketInputError(`Size precision is unavailable for "${asset.canonicalName}".`);
  }
  return digits;
}

export function roundPerpPrice(price: number, asset: ResolvedAsset): string {
  if (!Number.isFinite(price) || price <= 0) {
    throw new BracketInputError(`Could not calculate a positive price for "${asset.canonicalName}".`);
  }
  const rounded = Number(price.toPrecision(5)).toFixed(6 - sizeDecimals(asset));
  return normaliseDecimal(rounded, "price");
}

function checkPrice(value: string, field: string, asset: ResolvedAsset): string {
  const price = normaliseDecimal(value, field);
  const [integer = "", fraction = ""] = price.split(".");
  const maxDecimals = 6 - sizeDecimals(asset);
  const significant = `${integer}${fraction}`.replace(/^0+/, "").length;
  if (fraction.length > 0 && (fraction.length > maxDecimals || significant > 5)) {
    const nearest = Number(Number(price).toPrecision(5)).toFixed(maxDecimals);
    throw new BracketInputError(
      `Field "${field}" value "${value}" exceeds price precision for "${asset.canonicalName}" (5 significant figures and up to ${maxDecimals} decimal places). Nearest valid price: ${Number(nearest)}.`,
    );
  }
  return price;
}

function prepareSize(value: string, asset: ResolvedAsset, floor: boolean): string {
  const size = normaliseDecimal(value, "size");
  const digits = sizeDecimals(asset);
  const [integer = "", fraction = ""] = size.split(".");
  if (fraction.length <= digits) return size;
  if (!floor) {
    throw new BracketInputError(`Field "size" allows at most ${digits} decimal places for "${asset.canonicalName}".`);
  }
  const truncated = fraction.slice(0, digits);
  return normaliseDecimal(truncated ? `${integer}.${truncated}` : integer, "size");
}

function exitClientId(parent: string | undefined, type: ProtectiveExit["type"]): string {
  if (parent) {
    return `0x${createHash("sha256").update(`${parent.toLowerCase()}:${type}`).digest("hex").slice(0, 32)}`;
  }
  return `0x${randomBytes(16).toString("hex")}`;
}

function buildExits(
  payload: ProtectiveExitFields & { clientOrderId?: string },
  asset: ResolvedAsset,
  entrySide: OrderSide,
  referencePrice: number,
  size: string,
): ProtectiveExit[] {
  const exitSide: OrderSide = entrySide === "buy" ? "sell" : "buy";
  const exits: ProtectiveExit[] = [];

  for (const type of ["takeProfit", "stopLoss"] as const) {
    const absolute = payload[type];
    const percent = type === "takeProfit" ? payload.takeProfitPercent : payload.stopLossPercent;
    if (absolute === undefined && percent === undefined) continue;
    if (absolute !== undefined && percent !== undefined) {
      throw new BracketInputError(`Use either "${type}" or "${type}Percent", not both.`);
    }

    const above = (entrySide === "buy") === (type === "takeProfit");
    if (absolute === undefined && !above && (percent ?? 0) >= 100) {
      throw new BracketInputError(
        `"${type}Percent" must be below 100 for this ${entrySide === "buy" ? "long" : "short"} position.`,
      );
    }
    const triggerPrice =
      absolute !== undefined
        ? checkPrice(absolute, type, asset)
        : roundPerpPrice(referencePrice * (1 + ((above ? 1 : -1) * (percent ?? 0)) / 100), asset);
    const trigger = Number(triggerPrice);
    if (above ? trigger <= referencePrice : trigger >= referencePrice) {
      throw new BracketInputError(
        `"${type}" must be ${above ? "above" : "below"} the reference price ${referencePrice} for a ${entrySide === "buy" ? "long" : "short"} position.`,
      );
    }
    const limitPrice = roundPerpPrice(
      trigger * (exitSide === "buy" ? 1 + EXIT_SLIPPAGE : 1 - EXIT_SLIPPAGE),
      asset,
    );
    exits.push({
      type,
      side: exitSide,
      size,
      triggerPrice,
      limitPrice,
      clientOrderId: exitClientId(payload.clientOrderId, type),
    });
  }
  return exits;
}

function exitOrder(asset: ResolvedAsset, exit: ProtectiveExit): OrderWireInput {
  return {
    a: asset.assetId,
    b: exit.side === "buy",
    c: exit.clientOrderId,
    p: exit.limitPrice,
    r: true,
    s: exit.size,
    t: {
      trigger: {
        isMarket: true,
        tpsl: exit.type === "takeProfit" ? "tp" : "sl",
        triggerPx: exit.triggerPrice,
      },
    },
  };
}

export function prepareEntryBrackets(
  payload: MarketOrderPayload | LimitOrderPayload,
  asset: ResolvedAsset,
  mid: number | undefined,
  defaultMaxSlippage: number,
): PreparedBrackets {
  if (payload.reduceOnly) {
    throw new BracketInputError("Take-profit and stop-loss fields cannot be attached to a reduce-only order.");
  }
  const referencePrice = payload.action === "limit" ? Number(payload.price) : (mid ?? Number.NaN);
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
    throw new BracketInputError(`Could not find a reference price for "${asset.canonicalName}".`);
  }

  const isBuy = payload.side === "buy";
  const size = prepareSize(payload.size, asset, payload.action === "market");
  const slippage = payload.action === "market" ? (payload.maxSlippage ?? defaultMaxSlippage) : 0;
  const entryPrice =
    payload.action === "limit"
      ? checkPrice(payload.price, "price", asset)
      : roundPerpPrice(referencePrice * (isBuy ? 1 + slippage : 1 - slippage), asset);

  const entry: OrderWireInput = {
    a: asset.assetId,
    b: isBuy,
    ...(payload.clientOrderId !== undefined ? { c: payload.clientOrderId } : {}),
    p: entryPrice,
    r: false,
    s: size,
    t: {
      limit: {
        tif:
          payload.action === "market"
            ? "Ioc"
            : payload.postOnly
              ? "Alo"
              : payload.timeInForce === "IOC"
                ? "Ioc"
                : "Gtc",
      },
    },
  };
  const exits = buildExits(payload, asset, payload.side, referencePrice, size);
  return {
    plan: {
      grouping: "normalTpsl",
      referencePrice: normaliseDecimal(numberToDecimal(referencePrice), "referencePrice"),
      entryPrice,
      size,
      exits,
    },
    request: {
      grouping: "normalTpsl",
      orders: [entry, ...exits.map((exit) => exitOrder(asset, exit))],
    },
  };
}

export function preparePositionExits(
  payload: ProtectiveExitFields & { clientOrderId?: string; size?: string },
  asset: ResolvedAsset,
  mid: number | undefined,
  positionSize: string,
): PreparedBrackets {
  const signed = Number(positionSize);
  if (!Number.isFinite(signed) || signed === 0) {
    throw new BracketInputError(`No open Hyperliquid position for "${asset.canonicalName}".`);
  }
  if (mid === undefined || !Number.isFinite(mid) || mid <= 0) {
    throw new BracketInputError(`Could not find a reference price for "${asset.canonicalName}".`);
  }
  const currentSize = prepareSize(positionSize.replace(/^-/, ""), asset, false);
  const size = payload.size !== undefined ? prepareSize(payload.size, asset, false) : currentSize;
  if (Number(size) > Number(currentSize)) {
    throw new BracketInputError(
      `Field "size" exceeds the open "${asset.canonicalName}" position size (${currentSize}).`,
    );
  }
  const exits = buildExits(payload, asset, signed > 0 ? "buy" : "sell", mid, size);
  return {
    plan: {
      grouping: "na",
      referencePrice: normaliseDecimal(numberToDecimal(mid), "midPrice"),
      size,
      exits,
    },
    request: {
      grouping: "na",
      orders: exits.map((exit) => exitOrder(asset, exit)),
    },
  };
}
