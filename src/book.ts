import type { OrderBookLevel, OrderBookResponse, OrderSide } from "@siebly/hyperliquid-api";

export interface OrderBookSimulation {
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  spreadUsd: number;
  spreadBps: number;
  vwapFillPrice: number;
  estimatedSlippageBps: number;
  estimatedNotionalUsd: number;
  filledSize: number;
  unfilledSize: number;
  levelsConsumed: number;
  bookDepthComplete: boolean;
  wouldCrossBook?: boolean;
  bookTime: number;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function parseLevels(levels: readonly OrderBookLevel[]): Array<{ px: number; sz: number }> {
  const parsed: Array<{ px: number; sz: number }> = [];
  for (const level of levels) {
    const px = Number(level.px);
    const sz = Number(level.sz);
    if (Number.isFinite(px) && px > 0 && Number.isFinite(sz) && sz > 0) {
      parsed.push({ px, sz });
    }
  }
  return parsed;
}

export function simulateOrderBookFill(
  book: OrderBookResponse,
  side: OrderSide,
  size: number,
  limitPrice?: number,
): OrderBookSimulation | undefined {
  if (!Number.isFinite(size) || size <= 0) {
    return undefined;
  }

  const bids = parseLevels(book.levels[0] ?? []);
  const asks = parseLevels(book.levels[1] ?? []);
  const topBid = bids[0];
  const topAsk = asks[0];

  if (!topBid || !topAsk) {
    return undefined;
  }

  const bestBid = topBid.px;
  const bestAsk = topAsk.px;
  const midPrice = (bestBid + bestAsk) / 2;
  const spreadUsd = bestAsk - bestBid;
  const spreadBps = midPrice > 0 ? (spreadUsd / midPrice) * 10_000 : 0;

  const bookSide = side === "buy" ? asks : bids;
  let remaining = size;
  let notional = 0;
  let filled = 0;
  let levelsConsumed = 0;

  for (const level of bookSide) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, level.sz);
    notional += take * level.px;
    filled += take;
    remaining -= take;
    levelsConsumed += 1;
  }

  const vwapFillPrice = filled > 0 ? notional / filled : side === "buy" ? bestAsk : bestBid;
  const rawSlippageBps =
    midPrice > 0
      ? side === "buy"
        ? ((vwapFillPrice - midPrice) / midPrice) * 10_000
        : ((midPrice - vwapFillPrice) / midPrice) * 10_000
      : 0;

  const simulation: OrderBookSimulation = {
    bestBid: roundTo(bestBid, 6),
    bestAsk: roundTo(bestAsk, 6),
    midPrice: roundTo(midPrice, 6),
    spreadUsd: roundTo(spreadUsd, 6),
    spreadBps: roundTo(spreadBps, 2),
    vwapFillPrice: roundTo(vwapFillPrice, 6),
    estimatedSlippageBps: roundTo(rawSlippageBps, 2),
    estimatedNotionalUsd: roundTo(notional, 2),
    filledSize: roundTo(filled, 8),
    unfilledSize: roundTo(Math.max(0, remaining), 8),
    levelsConsumed,
    bookDepthComplete: remaining <= 1e-12,
    bookTime: book.time,
  };

  if (limitPrice !== undefined && Number.isFinite(limitPrice) && limitPrice > 0) {
    simulation.wouldCrossBook = side === "buy" ? limitPrice >= bestAsk : limitPrice <= bestBid;
  }

  return simulation;
}
