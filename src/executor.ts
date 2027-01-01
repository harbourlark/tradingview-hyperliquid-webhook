import {
  RestClient,
  HyperliquidApiError,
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
  type AccountDexRequest,
  type PerpAccountSummaryResponse,
  type SubmitOrderRequest,
  type CancelOrdersRequest,
  type FrontendOpenOrder,
} from "@siebly/hyperliquid-api";
import { createHash } from "node:crypto";
import {
  formatUnits,
  parsePositionUnits,
  planPosition,
  PositionInputError,
  type PositionPlan,
} from "./position.js";
import {
  BracketInputError,
  hasProtectiveExits,
  prepareEntryBrackets,
  preparePositionExits,
  type PreparedBrackets,
  type ProtectiveExitPlan,
} from "./bracket.js";
import { simulateOrderBookFill, type OrderBookSimulation } from "./book.js";
import type { ServerConfig } from "./config.js";
import type { WebhookPayload, ProtectPositionPayload, SetPositionPayload } from "./schema.js";

/** The exchange accepted at least part of a bracket request. Retrying could duplicate exposure. */
export class PartialBracketError extends Error {
  readonly statusCode = 422;
  readonly code = "PARTIAL_BRACKET";

  constructor(
    message: string,
    readonly orderResponse: ExchangeResponse<OrderResponseData>,
    readonly protectiveExits: ProtectiveExitPlan,
  ) {
    super(message);
    this.name = "PartialBracketError";
  }
}

/** A target-position alert stopped after writing, or writing had an unknown outcome. */
export class PartialPositionError extends Error {
  readonly statusCode = 422;
  readonly code = "PARTIAL_POSITION";

  constructor(
    message: string,
    readonly position: PositionExecution,
  ) {
    super(message);
    this.name = "PartialPositionError";
  }
}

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
    if (typeof status === "object" && status !== null && "error" in status) return status.error;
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
  /** Required for take-profit and stop-loss alerts. */
  submitOrder?(req: SubmitOrderRequest): Promise<ExchangeResponse<OrderResponseData>>;
  /** Required when set_position requests cancellation of existing orders. */
  getFrontendOpenOrders?(params?: AccountDexRequest): Promise<FrontendOpenOrder[]>;
  cancelOrders?(req: CancelOrdersRequest): Promise<ExchangeResponse<CancelResponseData>>;
  /** Required for protect and set_position alerts. */
  getPerpAccountSummary?(params?: AccountDexRequest): Promise<PerpAccountSummaryResponse>;
}

export interface PositionExecution extends PositionPlan {
  leverageResponse?: ExchangeResponse;
  cancelResponse?: ExchangeResponse<CancelResponseData>;
  orderResponses?: ExchangeResponse<OrderResponseData>[];
  protectionResponse?: ExchangeResponse<OrderResponseData>;
  resultingSize?: string;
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
  protectiveExits?: ProtectiveExitPlan;
  position?: PositionExecution;
  warnings?: string[];
  leverageResponse?: ExchangeResponse;
  orderResponse?: ExchangeResponse<OrderResponseData> | ExchangeResponse<CancelResponseData>;
}

export class HyperliquidWebhookExecutor {
  private readonly client: HyperliquidRestClientLike;
  private readonly config: ServerConfig;
  private liveQueue: Promise<void> = Promise.resolve();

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

  private async executeProtect(
    payload: ProtectPositionPayload,
    resolved: ResolvedAsset,
  ): Promise<ExecutionResult> {
    if (!hasProtectiveExits(payload)) {
      throw new WebhookInputError('Action "protect" requires takeProfit, stopLoss, takeProfitPercent, or stopLossPercent.');
    }
    if (!this.client.getPerpAccountSummary) {
      throw new Error("The configured Hyperliquid client does not support getPerpAccountSummary.");
    }
    if (!this.config.dryRun && !this.client.submitOrder) {
      throw new Error("The configured Hyperliquid client does not support submitOrder.");
    }
    if (
      this.config.dryRun &&
      this.client instanceof RestClient &&
      !this.config.accountAddress
    ) {
      throw new WebhookInputError(
        'Set HYPERLIQUID_ACCOUNT_ADDRESS to preview a "protect" alert using public account data.',
      );
    }

    const dex = hip3Dex(resolved.canonicalName);
    const summary = await this.client.getPerpAccountSummary({
      ...(dex ? { dex } : {}),
      ...(this.config.accountAddress ? { user: this.config.accountAddress } : {}),
    });
    const position = summary.assetPositions.find(
      (entry) => entry.position.coin === resolved.canonicalName,
    )?.position;
    const mids = await this.client.getAllMids(dex ? { dex } : {});
    const midPrice = mids[resolved.canonicalName];

    let prepared: PreparedBrackets;
    try {
      prepared = preparePositionExits(
        payload,
        resolved,
        midPrice !== undefined ? Number(midPrice) : undefined,
        position?.szi ?? "0",
      );
    } catch (err) {
      if (err instanceof BracketInputError) throw new WebhookInputError(err.message);
      throw err;
    }

    const result: ExecutionResult = {
      dryRun: this.config.dryRun,
      network: this.config.testnet ? "testnet" : "mainnet",
      action: "protect",
      symbol: resolved.canonicalName,
      assetIndex: resolved.assetId,
      alertId: payload.alertId,
      midPrice,
      protectiveExits: prepared.plan,
    };
    if (!this.config.dryRun && this.client.submitOrder) {
      const response = await this.client.submitOrder(prepared.request);
      checkProtectiveResponse(response, prepared.plan, true);
      result.orderResponse = response;
    }
    return result;
  }

  async execute(payload: WebhookPayload): Promise<ExecutionResult> {
    if (this.config.dryRun) return this.executeAlert(payload);
    // Live alerts run in order so target-position calculations use the preceding alert's result.
    const previous = this.liveQueue;
    let release!: () => void;
    this.liveQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await this.executeAlert(payload);
    } finally {
      release();
    }
  }


  private async executeSetPosition(
    payload: SetPositionPayload,
    resolved: ResolvedAsset,
  ): Promise<ExecutionResult> {
    const client = this.client;
    if (!client.getPerpAccountSummary) {
      throw new Error("The configured Hyperliquid client does not support getPerpAccountSummary.");
    }
    if (this.config.dryRun && client instanceof RestClient && !this.config.accountAddress) {
      throw new WebhookInputError(
        'Set HYPERLIQUID_ACCOUNT_ADDRESS to preview a "set_position" alert using public account data.',
      );
    }
    const dex = hip3Dex(resolved.canonicalName);
    const account: AccountDexRequest = {
      ...(dex ? { dex } : {}),
      ...(this.config.accountAddress ? { user: this.config.accountAddress } : {}),
    };
    const [summary, mids] = await Promise.all([
      client.getPerpAccountSummary(account),
      client.getAllMids(dex ? { dex } : {}),
    ]);
    if (!Array.isArray(summary.assetPositions)) {
      throw new Error("Hyperliquid did not return account positions.");
    }
    const current = summary.assetPositions.find(
      (entry) => entry.position.coin === resolved.canonicalName,
    )?.position?.szi ?? "0";
    const midPrice = mids[resolved.canonicalName];
    const mid = Number(midPrice ?? 0);
    const hasMid = Number.isFinite(mid) && mid > 0;
    let plan: PositionPlan;
    try {
      plan = planPosition(payload, resolved, current, midPrice, summary.marginSummary?.accountValue);
    } catch (err) {
      if (err instanceof PositionInputError) throw new WebhookInputError(err.message);
      throw err;
    }

    const position: PositionExecution = plan;
    const warnings: string[] = [];
    const opening = plan.orders.some((order) => !order.reduceOnly);
    let estimatedNotionalUsd: number | undefined;
    if (hasMid) {
      estimatedNotionalUsd = plan.orders.reduce(
        (sum, order) => sum + Number(order.size) * mid,
        0,
      );
      this.assertWithinNotionalCap(estimatedNotionalUsd, !opening);
      estimatedNotionalUsd = Math.round(estimatedNotionalUsd * 100) / 100;
    } else if (opening && this.config.maxNotionalUsd > 0) {
      throw new GuardrailError(
        "NOTIONAL_UNVERIFIED",
        `Could not estimate the USD notional for "${resolved.canonicalName}", so the MAX_NOTIONAL_USD cap cannot be checked.`,
      );
    }

    for (const [index, order] of plan.orders.entries()) {
      order.maxSlippage = payload.maxSlippage ?? this.config.defaultMaxSlippage;
      if (index > 0 && payload.clientOrderId) {
        order.clientOrderId = `0x${createHash("sha256")
          .update(`${payload.clientOrderId.toLowerCase()}:set_position:${index}`)
          .digest("hex")
          .slice(0, 32)}`;
      }
    }

    if (payload.cancelOpenOrders) {
      if (!client.getFrontendOpenOrders || (!this.config.dryRun && !client.cancelOrders)) {
        throw new Error("The configured Hyperliquid client does not support reading and cancelling open orders.");
      }
      const open = await client.getFrontendOpenOrders(account);
      if (!Array.isArray(open)) throw new Error("Hyperliquid did not return open orders.");
      const ids = new Set<number>();
      const collect = (orders: FrontendOpenOrder[], parentMatches = false): void => {
        for (const order of orders) {
          const matches = order.coin === resolved.canonicalName || (parentMatches && !order.coin);
          if (matches) ids.add(order.oid);
          if (order.children) collect(order.children, matches);
        }
      };
      collect(open);
      plan.cancelOrderIds = [...ids];
    }

    const wantsProtection = hasProtectiveExits(payload);
    const applyProtection = wantsProtection && (
      plan.orders.length > 0 || (payload.cancelOpenOrders === true && Number(current) !== 0)
    );
    let protection: PreparedBrackets | undefined;
    const protectionFor = (size: string): PreparedBrackets => preparePositionExits(
      {
        takeProfit: payload.takeProfit,
        stopLoss: payload.stopLoss,
        takeProfitPercent: payload.takeProfitPercent,
        stopLossPercent: payload.stopLossPercent,
        clientOrderId: payload.clientOrderId,
      },
      resolved,
      mid,
      size,
    );
    if (wantsProtection) {
      try {
        protection = protectionFor(applyProtection && plan.orders.length > 0 ? plan.targetSize : current);
      } catch (err) {
        if (err instanceof BracketInputError) throw new WebhookInputError(err.message);
        throw err;
      }
      if (!applyProtection) {
        protection = undefined;
        warnings.push("The position is already at the target or within tolerance. No new take-profit or stop-loss orders were placed.");
      }
    }
    if (!this.config.dryRun && protection && !client.submitOrder) {
      throw new Error("The configured Hyperliquid client does not support submitOrder.");
    }

    if (this.config.dryRun) {
      let simulation: OrderBookSimulation | undefined;
      const first = plan.orders[0];
      if (first) {
        const book = await client.getOrderBook({ coin: resolved.canonicalName });
        if (book) {
          simulation = simulateOrderBookFill(
            book,
            first.side,
            Math.abs(Number(plan.deltaSize)),
          );
        }
      }
      return this.positionResult(payload, resolved, position, midPrice, estimatedNotionalUsd, protection, warnings, simulation);
    }

    let wrote = false;
    const fail = (message: string, definiteRejection = false): never => {
      if (definiteRejection && !wrote) throw new ExchangeRejectionError(message);
      throw new PartialPositionError(
        `${message} Check the position and open orders on Hyperliquid before sending another alert.`,
        position,
      );
    };
    const write = async <T>(action: () => Promise<T>): Promise<T> => {
      try {
        return await action();
      } catch (err) {
        if (
          err instanceof HyperliquidApiError &&
          typeof err.response === "object" &&
          err.response !== null &&
          "status" in err.response &&
          err.response.status === "err"
        ) {
          return fail(`Hyperliquid rejected the request: ${err.message}.`, true);
        }
        return fail(`The outcome of a Hyperliquid request is unknown: ${err instanceof Error ? err.message : String(err)}.`);
      }
    };

    if (opening && payload.leverage !== undefined) {
      const response = await write(() => client.updateLeverage({
        asset: resolved.canonicalName,
        isCross: (payload.marginMode ?? "cross") === "cross",
        leverage: payload.leverage as number,
      }));
      position.leverageResponse = response;
      if (response.status === "err") fail(`Hyperliquid rejected the leverage update: ${response.response}.`, true);
      wrote = true;
    }

    if (plan.cancelOrderIds && plan.cancelOrderIds.length > 0 && client.cancelOrders) {
      const ids = plan.cancelOrderIds;
      const cancel = client.cancelOrders.bind(client);
      const response = await write(() => cancel({
        cancels: ids.map((oid) => ({ a: resolved.assetId, o: oid })),
      }));
      position.cancelResponse = response;
      if (response.status === "err") {
        fail(`Hyperliquid rejected the cancellation: ${response.response}.`, true);
      } else {
        const statuses = response.response.data?.statuses;
        if (statuses?.some((status) => status === "success")) wrote = true;
        if (!statuses || statuses.length !== ids.length || statuses.some((status) => status !== "success")) {
          const errors = statuses?.flatMap((status) =>
            typeof status === "object" && status !== null && "error" in status ? [status.error] : [],
          ) ?? [];
          const explicit = !!statuses && statuses.length === ids.length &&
            statuses.every((status) => typeof status === "object" && status !== null && "error" in status);
          fail(
            `Hyperliquid did not cancel every open order for "${resolved.canonicalName}"${errors.length ? ": " + errors.join("; ") : ""}.`,
            explicit,
          );
        }
        wrote = true;
      }
    }

    const digits = resolved.szDecimals as number;
    let resulting = parsePositionUnits(current, digits, "currentSize");
    position.orderResponses = [];
    let stopMessage: string | undefined;
    for (const order of plan.orders) {
      const response = await write(() => client.submitMarketOrder(order));
      position.orderResponses.push(response);
      if (response.status === "err") {
        stopMessage = `Hyperliquid rejected the set_position order: ${response.response}.`;
        if (!wrote) throw new ExchangeRejectionError(stopMessage);
        break;
      }
      const status = response.response.data?.statuses?.[0];
      if (status && typeof status === "object" && "error" in status) {
        stopMessage = `Hyperliquid rejected the set_position order: ${status.error}.`;
        if (!wrote) throw new ExchangeRejectionError(stopMessage);
        break;
      }
      wrote = true;
      if (!status || typeof status !== "object" || !("filled" in status)) {
        fail("Hyperliquid did not return a fill for the set_position order.");
      }
      if (status && typeof status === "object" && "filled" in status) {
        let filled: bigint;
        try {
          filled = parsePositionUnits(status.filled.totalSz, digits, "filledSize");
        } catch {
          return fail("Hyperliquid returned an invalid filled size.");
        }
        const requested = parsePositionUnits(order.size, digits, "size");
        if (filled < BigInt(0) || filled > requested) {
          fail("Hyperliquid returned an unexpected filled size.");
        }
        resulting += order.side === "buy" ? filled : -filled;
        position.resultingSize = formatUnits(resulting, digits);
        if (filled < requested) {
          stopMessage = `The set_position order filled ${status.filled.totalSz} of ${order.size} ${resolved.canonicalName}.`;
          break;
        }
      }
    }
    position.resultingSize = formatUnits(resulting, digits);

    if (protection && client.submitOrder) {
      const resultingText = position.resultingSize;
      const sameDirection = Number(resultingText) !== 0 &&
        (Number(resultingText) > 0) === (Number(plan.targetSize) > 0);
      if (sameDirection) {
        protection = protectionFor(resultingText);
        const request = protection.request;
        const submit = client.submitOrder.bind(client);
        const response = await write(() => submit(request));
        position.protectionResponse = response;
        try {
          checkProtectiveResponse(response, protection.plan, true);
        } catch (err) {
          fail(
            `${stopMessage ? stopMessage + " " : ""}${err instanceof Error ? err.message : String(err)}.`,
            err instanceof ExchangeRejectionError,
          );
        }
      } else {
        warnings.push("No resulting position in the target direction. Take-profit and stop-loss orders were not placed.");
      }
    }
    if (stopMessage) fail(stopMessage);

    return this.positionResult(payload, resolved, position, midPrice, estimatedNotionalUsd, protection, warnings);
  }

  private positionResult(
    payload: SetPositionPayload,
    resolved: ResolvedAsset,
    position: PositionExecution,
    midPrice: string | undefined,
    estimatedNotionalUsd: number | undefined,
    protection: PreparedBrackets | undefined,
    warnings: string[],
    simulation?: OrderBookSimulation,
  ): ExecutionResult {
    return {
      dryRun: this.config.dryRun,
      network: this.config.testnet ? "testnet" : "mainnet",
      action: "set_position",
      symbol: resolved.canonicalName,
      assetIndex: resolved.assetId,
      alertId: payload.alertId,
      midPrice,
      estimatedNotionalUsd,
      ...(simulation ? { orderBookSimulation: simulation } : {}),
      position,
      ...(protection ? { protectiveExits: protection.plan } : {}),
      ...(position.leverageResponse ? { leverageResponse: position.leverageResponse } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  private async executeAlert(payload: WebhookPayload): Promise<ExecutionResult> {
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
    if (payload.action === "protect") {
      return this.executeProtect(payload, resolved);
    }
    if (payload.action === "set_position") {
      return this.executeSetPosition(payload, resolved);
    }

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

    let brackets: PreparedBrackets | undefined;
    if (payload.action === "market" || payload.action === "limit") {
      if (hasProtectiveExits(payload)) {
        if (!this.config.dryRun && !this.client.submitOrder) {
          throw new Error("The configured Hyperliquid client does not support submitOrder.");
        }
        if (payload.action === "market" && (!this.config.dryRun || midPrice === undefined)) {
          const dex = hip3Dex(resolved.canonicalName);
          const mids = await this.client.getAllMids(dex ? { dex } : {});
          midPrice = mids[resolved.canonicalName] ?? mids[payload.symbol];
          const currentMid = Number(midPrice ?? 0);
          if (Number.isFinite(currentMid) && currentMid > 0) {
            this.assertWithinNotionalCap(Number(payload.size) * currentMid, payload.reduceOnly);
          } else if (this.config.maxNotionalUsd > 0) {
            throw new GuardrailError(
              "NOTIONAL_UNVERIFIED",
              `Could not estimate the USD notional for "${resolved.canonicalName}".`,
            );
          }
        }
        try {
          brackets = prepareEntryBrackets(
            payload,
            resolved,
            midPrice !== undefined ? Number(midPrice) : undefined,
            this.config.defaultMaxSlippage,
          );
        } catch (err) {
          if (err instanceof BracketInputError) throw new WebhookInputError(err.message);
          throw err;
        }
      }
    }
    const bracketResult = brackets ? { protectiveExits: brackets.plan } : {};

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
        ...bracketResult,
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

    if (brackets && this.client.submitOrder) {
      const response = await this.client.submitOrder(brackets.request);
      checkProtectiveResponse(response, brackets.plan, false);
      const warnings: string[] = [];
      if (response.status === "ok" && (payload.action === "limit" || payload.action === "market")) {
        const parent = response.response.data?.statuses?.[0];
        const immediate = payload.action === "market" || (payload.action === "limit" && !payload.postOnly && payload.timeInForce === "IOC");
        if (immediate && parent && typeof parent === "object" && "filled" in parent && Number(parent.filled.totalSz) < Number(brackets.plan.size)) {
          warnings.push(
            "The entry was only partially filled. Attached take-profit and stop-loss orders activate when the entry fully fills. Check the position and open orders on Hyperliquid.",
          );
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
        orderResponse: response,
        protectiveExits: brackets.plan,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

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

function checkProtectiveResponse(
  response: ExchangeResponse<OrderResponseData>,
  plan: ProtectiveExitPlan,
  standalone: boolean,
): void {
  if (response.status === "err") {
    throw new ExchangeRejectionError(`Hyperliquid rejected the request: ${response.response}`);
  }
  const statuses = response.response.data?.statuses;
  if (!statuses) {
    throw new PartialBracketError(
      "Hyperliquid did not return order statuses. Check the position and open orders before sending another alert.",
      response,
      plan,
    );
  }
  const first = statuses[0];
  if (!standalone && first && typeof first === "object" && "error" in first) {
    throw new ExchangeRejectionError(`Hyperliquid rejected the entry order: ${first.error}`);
  }
  const errors = statuses.flatMap((status) =>
    status && typeof status === "object" && "error" in status ? [status.error] : [],
  );
  if (errors.length > 0) {
    if (standalone && errors.length === statuses.length) {
      throw new ExchangeRejectionError(`Hyperliquid rejected the protect request: ${errors.join("; ")}`);
    }
    throw new PartialBracketError(
      `Hyperliquid rejected part of the protective orders: ${errors.join("; ")}. Check the position and open orders before sending another alert.`,
      response,
      plan,
    );
  }
  const expected = plan.exits.length + (standalone ? 0 : 1);
  if (statuses.length < expected) {
    throw new PartialBracketError(
      "Hyperliquid returned fewer order statuses than expected. Check the position and open orders before sending another alert.",
      response,
      plan,
    );
  }
}
