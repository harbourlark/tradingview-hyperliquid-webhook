import {
  RestClient,
  type AllMidsResponse,
  type CancelOrdersByClientOrderIdRequest,
  type ExchangeResponse,
  type GetOrderBookRequest,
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

export type GuardrailCode = "COIN_NOT_ALLOWED" | "MAX_NOTIONAL_EXCEEDED";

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
  getAllMids(): Promise<AllMidsResponse>;
  resolveAsset(symbol: string): Promise<ResolvedAsset>;
  getOrderBook(params: GetOrderBookRequest): Promise<OrderBookResponse | null>;
  updateLeverage(req: UpdateLeverageRequest): Promise<ExchangeResponse>;
  submitMarketOrder(req: SubmitMarketOrderRequest): Promise<ExchangeResponse<unknown>>;
  submitLimitOrder(req: SubmitLimitOrderRequest): Promise<ExchangeResponse<unknown>>;
  submitMarketClose(req: SubmitMarketCloseRequest): Promise<ExchangeResponse<unknown>>;
  cancelOrdersByClientOrderId(req: CancelOrdersByClientOrderIdRequest): Promise<ExchangeResponse<unknown>>;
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
  orderResponse?: ExchangeResponse<unknown>;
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

    const resolved: ResolvedAsset = await this.client.resolveAsset(payload.symbol);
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
        const mids = await this.client.getAllMids();
        midPrice = mids[resolved.canonicalName] ?? mids[payload.symbol];
        const refPrice = payload.action === "limit" ? Number(payload.price) : Number(midPrice ?? 0);
        if (Number.isFinite(refPrice) && refPrice > 0) {
          estimatedNotionalUsd = Math.round(Number(payload.size) * refPrice * 100) / 100;
          this.assertWithinNotionalCap(estimatedNotionalUsd, payload.reduceOnly);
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

    let orderResponse: ExchangeResponse<unknown>;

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
