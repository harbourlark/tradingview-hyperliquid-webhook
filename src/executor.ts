import {
  RestClient,
  type CancelOrdersByClientOrderIdRequest,
  type ExchangeResponse,
  type ResolvedAsset,
  type SubmitLimitOrderRequest,
  type SubmitMarketCloseRequest,
  type SubmitMarketOrderRequest,
  type UpdateLeverageRequest,
} from "@siebly/hyperliquid-api";
import type { ServerConfig } from "./config.js";
import type { WebhookPayload } from "./schema.js";

export interface ExecutionResult {
  dryRun: boolean;
  network: "testnet" | "mainnet";
  action: WebhookPayload["action"];
  symbol: string;
  assetIndex: number;
  midPrice?: string;
  estimatedNotionalUsd?: number;
  leverageResponse?: ExchangeResponse;
  orderResponse?: ExchangeResponse<unknown>;
}

export class HyperliquidWebhookExecutor {
  private readonly client: RestClient;
  private readonly config: ServerConfig;

  constructor(config: ServerConfig) {
    this.config = config;
    this.client = new RestClient({
      testnet: config.testnet,
      privateKey: config.privateKey,
      accountAddress: config.accountAddress,
    });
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
    const resolved: ResolvedAsset = await this.client.resolveAsset(payload.symbol);
    const network = this.config.testnet ? "testnet" : "mainnet";

    let midPrice: string | undefined;
    let estimatedNotionalUsd: number | undefined;

    if (payload.action === "market" || payload.action === "limit") {
      const mids = await this.client.getAllMids();
      midPrice = mids[resolved.canonicalName] ?? mids[payload.symbol];
      const refPrice = payload.action === "limit" ? Number(payload.price) : Number(midPrice ?? 0);
      if (Number.isFinite(refPrice) && refPrice > 0) {
        estimatedNotionalUsd = Number(payload.size) * refPrice;
        if (
          !payload.reduceOnly &&
          this.config.maxNotionalUsd > 0 &&
          estimatedNotionalUsd > this.config.maxNotionalUsd
        ) {
          throw new Error(
            `Order notional ($${estimatedNotionalUsd.toFixed(2)}) exceeds MAX_NOTIONAL_USD ($${this.config.maxNotionalUsd}).`,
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
        midPrice,
        estimatedNotionalUsd,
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
      midPrice,
      estimatedNotionalUsd,
      leverageResponse,
      orderResponse,
    };
  }
}
