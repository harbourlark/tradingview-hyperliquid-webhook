import type { OrderSide, ResolvedAsset, SubmitMarketOrderRequest } from "@siebly/hyperliquid-api";
import type { SetPositionPayload } from "./schema.js";

export class PositionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PositionInputError";
  }
}

interface Ratio {
  n: bigint;
  d: bigint;
}

const ZERO = BigInt(0);
const TEN = BigInt(10);

function abs(value: bigint): bigint {
  return value < ZERO ? -value : value;
}

function ratio(value: string, field: string): Ratio {
  const text = value.trim();
  const match = text.length <= 100
    ? /^([+-]?)(\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+))?$/i.exec(text)
    : null;
  if (!match) throw new PositionInputError(`Field "${field}" must be a decimal number.`);
  const sign = match[1] === "-" ? BigInt(-1) : BigInt(1);
  const [integer = "", fraction = ""] = (match[2] ?? "").split(".");
  const exponent = Number(match[3] ?? "0");
  if (Math.abs(exponent) > 100) {
    throw new PositionInputError(`Field "${field}" is outside the supported range.`);
  }
  let n = sign * BigInt(`${integer || "0"}${fraction}`);
  let d = TEN ** BigInt(fraction.length);
  if (exponent >= 0) n *= TEN ** BigInt(exponent);
  else d *= TEN ** BigInt(-exponent);
  const result = Number(n) / Number(d);
  if (!Number.isFinite(result)) {
    throw new PositionInputError(`Field "${field}" is outside the supported range.`);
  }
  return { n, d };
}

function multiply(a: Ratio, b: Ratio): Ratio {
  return { n: a.n * b.n, d: a.d * b.d };
}

export function formatUnits(value: bigint, digits: number): string {
  const text = abs(value).toString().padStart(digits + 1, "0");
  const integer = digits === 0 ? text : text.slice(0, -digits);
  const fraction = digits === 0 ? "" : text.slice(-digits).replace(/0+$/, "");
  return `${value < ZERO ? "-" : ""}${integer}${fraction ? "." + fraction : ""}`;
}

function units(value: Ratio, digits: number): bigint {
  return (value.n * TEN ** BigInt(digits)) / value.d;
}

export function parseSignedDecimal(value: unknown, field: string): string {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new PositionInputError(`Field "${field}" must be a decimal number.`);
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new PositionInputError(`Field "${field}" must be a decimal number.`);
  }
  const parsed = ratio(String(value), field);
  if (parsed.n === ZERO) return "0";
  // Preserve every supplied decimal place until the market precision is known.
  let n = parsed.n;
  let d = parsed.d;
  const factors = (v: bigint, f: bigint): number => {
    let count = 0;
    while (v % f === ZERO) {
      v /= f;
      count++;
    }
    return count;
  };
  const two = factors(d, BigInt(2));
  const five = factors(d, BigInt(5));
  const digits = Math.max(two, five);
  if (digits > 100) throw new PositionInputError(`Field "${field}" has too many decimal places.`);
  const scale = TEN ** BigInt(digits);
  n = (n * scale) / d;
  d = scale;
  return formatUnits(n, digits);
}

export function parsePositionUnits(value: string, digits: number, field: string): bigint {
  const parsed = ratio(value, field);
  const scaled = parsed.n * TEN ** BigInt(digits);
  if (scaled % parsed.d !== ZERO) {
    throw new PositionInputError(`Field "${field}" exceeds the market size precision.`);
  }
  return scaled / parsed.d;
}

export interface PositionOrder extends SubmitMarketOrderRequest {
  side: OrderSide;
  reduceOnly: boolean;
}

export interface PositionPlan {
  currentSize: string;
  targetSize: string;
  deltaSize: string;
  status: "adjust" | "unchanged" | "within_tolerance";
  orders: PositionOrder[];
  cancelOrderIds?: number[];
}

export function planPosition(
  payload: SetPositionPayload,
  asset: ResolvedAsset,
  currentText: string,
  midText: string | undefined,
  equityText: string,
): PositionPlan {
  const digits = asset.szDecimals;
  if (digits === undefined || !Number.isInteger(digits) || digits < 0 || digits > 6) {
    throw new PositionInputError(`Size precision is unavailable for "${asset.canonicalName}".`);
  }
  const current = parsePositionUnits(currentText, digits, "currentSize");
  let targetRatio: Ratio;
  if (payload.targetSize !== undefined) {
    targetRatio = ratio(payload.targetSize, "targetSize");
  } else {
    const mid = midText !== undefined ? ratio(midText, "midPrice") : undefined;
    if (!mid || mid.n <= ZERO) {
      throw new PositionInputError(`Could not find a reference price for "${asset.canonicalName}".`);
    }
    let notional: Ratio;
    if (payload.targetNotionalUsd !== undefined) {
      notional = ratio(payload.targetNotionalUsd, "targetNotionalUsd");
    } else if (payload.targetEquityPercent !== undefined) {
      const equity = ratio(equityText, "accountValue");
      if (equity.n <= ZERO) {
        throw new PositionInputError("Account value must be positive to use targetEquityPercent.");
      }
      notional = multiply(
        equity,
        multiply(ratio(payload.targetEquityPercent, "targetEquityPercent"), { n: BigInt(1), d: BigInt(100) }),
      );
    } else {
      throw new PositionInputError("A target position is required.");
    }
    targetRatio = { n: notional.n * mid.d, d: notional.d * mid.n };
  }

  const target = units(targetRatio, digits);
  if (target === ZERO && targetRatio.n !== ZERO) {
    throw new PositionInputError(
      `The target position rounds to zero for "${asset.canonicalName}". Increase the target or explicitly send a zero target to close.`,
    );
  }
  const delta = target - current;
  const plan: PositionPlan = {
    currentSize: formatUnits(current, digits),
    targetSize: formatUnits(target, digits),
    deltaSize: formatUnits(delta, digits),
    status: "adjust",
    orders: [],
  };
  if (delta === ZERO) {
    plan.status = "unchanged";
    return plan;
  }
  if (target !== ZERO && payload.tolerancePercent !== undefined && payload.tolerancePercent > 0) {
    const tolerance = ratio(String(payload.tolerancePercent), "tolerancePercent");
    if (abs(delta) * BigInt(100) * tolerance.d <= abs(target) * tolerance.n) {
      plan.status = "within_tolerance";
      return plan;
    }
  }

  const side: OrderSide = delta > ZERO ? "buy" : "sell";
  const order = (size: bigint, reduceOnly: boolean): PositionOrder => ({
    symbol: asset.canonicalName,
    side,
    size: formatUnits(abs(size), digits),
    reduceOnly,
    ...(payload.maxSlippage !== undefined ? { maxSlippage: payload.maxSlippage } : {}),
  });
  const reversal = (current > ZERO && target < ZERO) || (current < ZERO && target > ZERO);
  if (reversal) {
    plan.orders.push(order(current, true), order(target, false));
  } else {
    const reducing = current !== ZERO &&
      abs(target) < abs(current) &&
      (target === ZERO || (current > ZERO) === (target > ZERO));
    plan.orders.push(order(delta, reducing));
  }
  plan.orders.forEach((entry, index) => {
    if (index === 0 && payload.clientOrderId !== undefined) entry.clientOrderId = payload.clientOrderId;
  });
  return plan;
}
