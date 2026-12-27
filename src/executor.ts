import {
  RestClient,
  type AllMidsResponse,
  type CancelOrdersByClientOrderIdRequest,
  type CancelResponseData,
  type ExchangeResponse,
  type GetOrderBookRequest,
  type OrderResponseData,
  type OrderBookResponse,
  type ResolvedAsset,
  type SubmitLimitOrderRequest,
  type SubmitMarketCloseRequest,
  type SubmitMarketOrderRequest,
  type UpdateLeverageRequest,
} from "@siebly/hyperliquid-api";
import { simulateOrderBookFill, type OrderBookSimulation } from "./book.js";
import type { ServerConfig } from "./config.js";
import type { WebhookPayload } from "./schema.js";

export type GuardrailCode = "COIN_NOT_ALLOWED" | "MAX_NOTIONAL_EXCEEDED" | "NOTIONAL_UNVERIFIED";

/** Invalid alert input discovered during execution (unknown or unsupported market). Maps to HTTP 400. */
export class WebhookInputError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "WebhookInputError";
  }
}

/** Hyperliquid accepted the request but rejected the order or cancel itself. Maps to HTTP 422. */
export class ExchangeRejectionError extends Error {
  readonly statusCode = 422;

  constructor(message: string) {
    super(message);
    this.name = "ExchangeRejectionError";
  }
}

/**
 * Hyperliquid reports per-order and per-cancel rejections inside `response.data.statuses`
 * while the outer response status stays "ok". Returns the first rejection message, if any.
 */
function findRejection(
  response: ExchangeResponse<OrderResponseData> | ExchangeResponse<CancelResponseData>,
): string | undefined {
  if (response.status === "err") return response.response;
  for (const status of response.response.data.statuses) {
    if (typeof status === "object" && "error" in status) return status.error;
  }
  return undefined;
}

function hip3Dex(canonicalName: string): string | undefined {
  const colon = canonicalName.indexOf(":");
  return colon > 0 ? canonicalName.slice(0, colon) : undefined;
}

export class GuardrailError extends Error {
  readonly code: GuardrailCode;
  readonly statusCode = 422;

  constructor(code: GuardrailCode, message: string) {
    super(message);
    this.name = "GuardrailError";
    this.code = code;
  }
}

export interface HyperliquidRestClientLike {
  getAllMids(params?: { dex?: string }): Promise<AllMidsResponse>;
  resolveAsset(symbol: string): Promise<ResolvedAsset>;
  getOrderBook(params: GetOrderBookRequest): Promise<OrderBookResponse | null>;
  updateLeverage(req: UpdateLeverageRequest): Promise<ExchangeResponse>;
  submitMarketOrder(req: SubmitMarketOrderRequest): Promise<ExchangeResponse<OrderResponseData>>;
  submitLimitOrder(req: SubmitLimitOrderRequest): Promise<ExchangeResponse<OrderResponseData>>;
  submitMarketClose(req: SubmitMarketCloseRequest): Promise<ExchangeResponse<OrderResponseData>>;
  cancelOrdersByClientOrderId(
    req: CancelOrdersByClientOrderIdRequest,
  ): Promise<ExchangeResponse<CancelResponseData>>;
}

export interface ExecutionResult {
  dryRun: boolean;
  network: "testnet" | "mainnet";
  action: WebhookPayload["action"];
  symbol: string;
  assetIndex: number;
  alertId?: string;
  midPrice?: string;
  estimatedNotionalUsd?: number;
  orderBookSimulation?: OrderBookSimulation;
  leverageResponse?: ExchangeResponse;
  orderResponse?: ExchangeResponse<OrderResponseData> | ExchangeResponse<CancelResponseData>;
}

export class HyperliquidWebhookExecutor {
  private readonly client: HyperliquidRestClientLike;
  private readonly config: ServerConfig;

  constructor(config: ServerConfig, client?: HyperliquidRestClientLike) {
    this.config = config;
    this.client =
      client ??
      new RestClient({
        testnet: config.testnet,
        privateKey: config.privateKey,
        accountAddress: config.accountAddress,
      });
  }

  private assertCoinAllowed(symbol: string): void {
    if (this.config.allowedCoins.length === 0) return;
    const upper = symbol.toUpperCase();
    if (!this.config.allowedCoins.includes(upper)) {
      throw new GuardrailError(
        "COIN_NOT_ALLOWED",
        `Coin "${upper}" is not in ALLOWED_COINS (${this.config.allowedCoins.join(", ")}).`,
      );
    }
  }

  private assertWithinNotionalCap(estimatedNotionalUsd: number, reduceOnly?: boolean): void {
    if (
      !reduceOnly &&
      this.config.maxNotionalUsd > 0 &&
      estimatedNotionalUsd > this.config.maxNotionalUsd
    ) {
      throw new GuardrailError(
        "MAX_NOTIONAL_EXCEEDED",
        `Order notional ($${estimatedNotionalUsd.toFixed(2)}) exceeds MAX_NOTIONAL_USD ($${this.config.maxNotionalUsd}).`,
      );
    }
  }

  async checkHealth(): Promise<{ ok: boolean; network: "testnet" | "mainnet"; marketsCount: number }> {
    const mids = await this.client.getAllMids();
    return {
      ok: true,
      network: this.config.testnet ? "testnet" : "mainnet",
      marketsCount: Object.keys(mids).length,
    };
  }

  async execute(payload: WebhookPayload): Promise<ExecutionResult> {
    this.assertCoinAllowed(payload.symbol);

    let resolved: ResolvedAsset;
    try {
      resolved = await this.client.resolveAsset(payload.symbol);
    } catch (err) {
      if (err instanceof RangeError) {
        throw new WebhookInputError(
          `Unknown Hyperliquid market "${payload.symbol}". Use the Hyperliquid coin name, for example "BTC", "kPEPE", or a HIP-3 name such as "xyz:AAPL".`,
        );
      }
      throw err;
    }

    if (resolved.kind === "spot" || resolved.kind === "outcome") {
      throw new WebhookInputError(
        `"${payload.symbol}" is a Hyperliquid ${resolved.kind} market. This webhook server only routes perpetual orders.`,
      );
    }

    this.assertCoinAllowed(resolved.canonicalName);

    const network = this.config.testnet ? "testnet" : "mainnet";

    let midPrice: string | undefined;
    let estimatedNotionalUsd: number | undefined;
    let orderBookSimulation: OrderBookSimulation | undefined;

    if (payload.action === "market" || payload.action === "limit") {
      if (this.config.dryRun) {
        const book = await this.client.getOrderBook({ coin: resolved.canonicalName });
        if (book) {
          orderBookSimulation = simulateOrderBookFill(
            book,
            payload.side,
            Number(payload.size),
            payload.action === "limit" ? Number(payload.price) : undefined,
          );
        }
      }

      if (orderBookSimulation) {
        midPrice = String(orderBookSimulation.midPrice);
        estimatedNotionalUsd =
          payload.action === "limit"
            ? Math.round(Number(payload.size) * Number(payload.price) * 100) / 100
            : orderBookSimulation.estimatedNotionalUsd;
        this.assertWithinNotionalCap(estimatedNotionalUsd, payload.reduceOnly);
      } else {
        // HIP-3 mids are only returned when the HIP-3 DEX name is requested.
        const dex = hip3Dex(resolved.canonicalName);
        const mids = await this.client.getAllMids(dex ? { dex } : {});
        midPrice = mids[resolved.canonicalName] ?? mids[payload.symbol];
        const refPrice = payload.action === "limit" ? Number(payload.price) : Number(midPrice ?? 0);
        if (Number.isFinite(refPrice) && refPrice > 0) {
          estimatedNotionalUsd = Math.round(Number(payload.size) * refPrice * 100) / 100;
          this.assertWithinNotionalCap(estimatedNotionalUsd, payload.reduceOnly);
        } else if (!payload.reduceOnly && this.config.maxNotionalUsd > 0) {
          throw new GuardrailError(
            "NOTIONAL_UNVERIFIED",
            `Could not estimate the USD notional for "${resolved.canonicalName}", so the MAX_NOTIONAL_USD cap cannot be checked. Retry later or send a limit alert with a price.`,
          );
        }
      }
    }

    if (this.config.dryRun) {
      return {
        dryRun: true,
        network,
        action: payload.action,
        symbol: resolved.canonicalName,
        assetIndex: resolved.assetId,
        alertId: payload.alertId,
        midPrice,
        estimatedNotionalUsd,
        orderBookSimulation,
      };
    }

    let leverageResponse: ExchangeResponse | undefined;
    if (
      (payload.action === "market" || payload.action === "limit") &&
      payload.leverage !== undefined
    ) {
      const leverageReq: UpdateLeverageRequest = {
        asset: resolved.canonicalName,
        isCross: (payload.marginMode ?? "cross") === "cross",
        leverage: Math.round(payload.leverage),
      };
      leverageResponse = await this.client.updateLeverage(leverageReq);
    }

    let orderResponse: ExchangeResponse<OrderResponseData> | ExchangeResponse<CancelResponseData>;

    switch (payload.action) {
      case "market": {
        const req: SubmitMarketOrderRequest = {
          symbol: resolved.canonicalName,
          side: payload.side,
          size: payload.size,
          reduceOnly: payload.reduceOnly,
          maxSlippage: payload.maxSlippage ?? this.config.defaultMaxSlippage,
          clientOrderId: payload.clientOrderId,
        };
        orderResponse = await this.client.submitMarketOrder(req);
        break;
      }

      case "limit": {
        const req: SubmitLimitOrderRequest = {
          symbol: resolved.canonicalName,
          side: payload.side,
          size: payload.size,
          price: payload.price,
          postOnly: payload.postOnly,
          reduceOnly: payload.reduceOnly,
          timeInForce: payload.timeInForce,
          clientOrderId: payload.clientOrderId,
        };
        orderResponse = await this.client.submitLimitOrder(req);
        break;
      }

      case "close": {
        const req: SubmitMarketCloseRequest = {
          symbol: resolved.canonicalName,
          size: payload.size,
          maxSlippage: payload.maxSlippage ?? this.config.defaultMaxSlippage,
          clientOrderId: payload.clientOrderId,
        };
        orderResponse = await this.client.submitMarketClose(req);
        break;
      }

      case "cancel_cloid": {
        const req: CancelOrdersByClientOrderIdRequest = {
          cancels: [{ asset: resolved.canonicalName, cloid: payload.clientOrderId }],
        };
        orderResponse = await this.client.cancelOrdersByClientOrderId(req);
        break;
      }
    }

    const rejection = findRejection(orderResponse);
    if (rejection !== undefined) {
      throw new ExchangeRejectionError(`Hyperliquid rejected the ${payload.action} request: ${rejection}`);
    }

    return {
      dryRun: false,
      network,
      action: payload.action,
      symbol: resolved.canonicalName,
      assetIndex: resolved.assetId,
      alertId: payload.alertId,
      midPrice,
      estimatedNotionalUsd,
      leverageResponse,
      orderResponse,
    };
  }
}
