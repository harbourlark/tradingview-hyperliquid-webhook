import {
  RestClient,
  type GetOrderStatusRequest,
  type GetUserFillsByTimeRequest,
  type FrontendOpenOrder,
  type OrderState,
  type OrderStatusResponse,
  type UserFill,
} from "@siebly/hyperliquid-api";
import type { ServerConfig } from "./config.js";
import type { PositionExecution } from "./executor.js";
import type { AlertLogEntry, RecordedOrder } from "./logger.js";

export interface ReconciliationClient {
  getOrderStatus(params: GetOrderStatusRequest): Promise<OrderStatusResponse>;
  getUserFillsByTime(params: GetUserFillsByTimeRequest): Promise<UserFill[]>;
}

export class ReconciliationConfigError extends Error {}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function validOid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function ordersFrom(
  response: unknown,
  role: (index: number) => RecordedOrder["role"],
): RecordedOrder[] {
  const data = object(object(object(response)?.response)?.data);
  const statuses = data?.statuses;
  if (!Array.isArray(statuses)) return [];
  const orders: RecordedOrder[] = [];
  statuses.forEach((status, index) => {
    const item = object(status);
    const oid = object(item?.resting)?.oid ?? object(item?.filled)?.oid;
    if (validOid(oid)) orders.push({ oid, role: role(index) });
  });
  return orders;
}

export function collectRecordedOrders(
  input: { action?: string; orderResponse?: unknown; position?: PositionExecution; protective?: boolean },
): RecordedOrder[] {
  if (input.action === "cancel_cloid") return [];
  const orders = ordersFrom(input.orderResponse, (index) =>
    input.action === "protect" || (input.protective && index > 0) ? "protection" : "order",
  );
  for (const response of input.position?.orderResponses ?? []) {
    orders.push(...ordersFrom(response, () => "order"));
  }
  orders.push(...ordersFrom(input.position?.protectionResponse, () => "protection"));
  return [...new Map(orders.map((order) => [order.oid, order])).values()];
}

export type RecordedFill = Pick<
  UserFill,
  "oid" | "tid" | "coin" | "side" | "time" | "hash"
> & {
  price: number;
  size: number;
  closedPnl: number;
};

export interface ReconciledOrder {
  oid: number;
  role: RecordedOrder["role"];
  status: OrderState | "unknownOid";
  statusTime?: string;
  coin?: string;
  side?: "A" | "B";
  originalSize?: number;
  remainingSize?: number;
  filledSize: number;
  filledNotionalUsd: number;
  averageFillPrice: number | null;
  slippageBps: number | null;
  closedPnl: number;
  fills: RecordedFill[];
}

export interface ReconciledAlert {
  id?: string;
  alertId?: string;
  ts: string;
  symbol?: string;
  action?: string;
  status: "reconciled" | "dry_run" | "skipped" | "unlinked" | "context_mismatch";
  message?: string;
  referencePrice?: number;
  orders: ReconciledOrder[];
}

export interface ReconciliationReport {
  generatedAt: string;
  network: "testnet" | "mainnet";
  account: string;
  fillsTruncated: boolean;
  summary: {
    alerts: number;
    reconciled: number;
    skipped: number;
    fillCount: number;
    filledNotionalUsd: number;
    closedPnl: number;
  };
  alerts: ReconciledAlert[];
}

function finite(value: unknown, name: string): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new Error(`Hyperliquid returned an invalid ${name}.`);
  return n;
}

interface WorkingAlert {
  entry: AlertLogEntry;
  result: ReconciledAlert;
  start?: number;
}

const FILL_PAGE_SIZE = 2000;
const MAX_FILL_PAGES = 10;
const CLOCK_ALLOWANCE_MS = 5 * 60 * 1000;

export class AlertReconciler {
  private readonly client: ReconciliationClient;

  constructor(private readonly config: ServerConfig, client?: ReconciliationClient) {
    this.client = client ?? new RestClient({ testnet: config.testnet });
  }

  async reconcile(entries: readonly AlertLogEntry[]): Promise<ReconciliationReport> {
    const account = this.config.accountAddress;
    if (!account) {
      throw new ReconciliationConfigError(
        "Set HYPERLIQUID_ACCOUNT_ADDRESS to the public account address to reconcile alerts. No private key is required.",
      );
    }
    const network = this.config.testnet ? "testnet" : "mainnet";
    const now = Date.now();
    const working: WorkingAlert[] = entries.map((entry) => ({
      entry,
      result: {
        id: entry.id,
        alertId: entry.alertId,
        ts: entry.ts,
        symbol: entry.symbol,
        action: entry.action,
        status: "skipped",
        ...(entry.referencePrice !== undefined ? { referencePrice: entry.referencePrice } : {}),
        orders: [],
      },
    }));

    const statusCache = new Map<string, Promise<OrderStatusResponse>>();
    const getStatus = (oid: number | string) => {
      const key = String(oid).toLowerCase();
      let request = statusCache.get(key);
      if (!request) {
        request = this.client.getOrderStatus({ user: account, oid });
        statusCache.set(key, request);
      }
      return request;
    };

    for (const item of working) {
      const { entry, result } = item;
      if (entry.dryRun === true) {
        result.status = "dry_run";
        result.message = "Dry-run alerts do not submit orders to Hyperliquid.";
        continue;
      }
      if (
        entry.event === "webhook_duplicate" ||
        entry.event === "webhook_auth_rejected" ||
        entry.action === "cancel_cloid"
      ) {
        result.message = "Duplicate, unauthenticated and cancellation records are not matched to submitted orders.";
        continue;
      }
      if (
        (entry.network !== undefined && entry.network !== network) ||
        (entry.account !== undefined && entry.account.toLowerCase() !== account.toLowerCase())
      ) {
        result.status = "context_mismatch";
        result.message = "This alert was recorded for a different network or account.";
        continue;
      }

      let recorded = Array.isArray(entry.orders)
        ? entry.orders.filter((order) => order && validOid(order.oid))
        : [];
      if (recorded.length === 0 && entry.position) {
        recorded = collectRecordedOrders({ action: entry.action, position: entry.position });
      }
      if (recorded.length === 0 && entry.clientOrderId) {
        const status = await getStatus(entry.clientOrderId);
        if (status.status === "order") {
          recorded = [{
            oid: status.order.order.oid,
            role: entry.action === "protect" ? "protection" : "order",
          }];
        }
      }
      if (recorded.length === 0) {
        result.status = "unlinked";
        result.message = entry.clientOrderId
          ? "Hyperliquid did not return an order for this client order ID."
          : "No Hyperliquid order ID was recorded for this alert.";
        continue;
      }

      const queue = [...recorded];
      const seen = new Set<number>();
      while (queue.length > 0) {
        const next = queue.shift()!;
        if (seen.has(next.oid)) continue;
        seen.add(next.oid);
        const status = await getStatus(next.oid);
        const order: ReconciledOrder = {
          oid: next.oid,
          role: next.role,
          status: "unknownOid",
          filledSize: 0,
          filledNotionalUsd: 0,
          averageFillPrice: null,
          slippageBps: null,
          closedPnl: 0,
          fills: [],
        };
        if (status.status === "order") {
          const detail: FrontendOpenOrder = status.order.order;
          const coin = detail.coin;
          order.status = status.order.status;
          order.statusTime = new Date(status.order.statusTimestamp).toISOString();
          order.coin = coin;
          order.side = detail.side;
          order.originalSize = finite(detail.origSz, "original order size");
          order.remainingSize = finite(detail.sz, "remaining order size");
          const start = Math.min(Date.parse(entry.ts), detail.timestamp);
          if (Number.isFinite(start)) item.start = Math.min(item.start ?? start, start);
          for (const child of detail.children ?? []) {
            if (validOid(child.oid) && !seen.has(child.oid) && queue.length + seen.size < 50) {
              queue.push({ oid: child.oid, role: "protection" });
            }
          }
        }
        result.orders.push(order);
      }
      const entryTime = Date.parse(entry.ts);
      if (Number.isFinite(entryTime)) item.start = Math.min(item.start ?? entryTime, entryTime);
      result.status = "reconciled";
    }

    const linked = working.filter((item) => item.result.status === "reconciled");
    let fills: UserFill[] = [];
    let fillsTruncated = false;
    if (linked.length > 0) {
      const start = Math.max(0, Math.min(...linked.map((item) => item.start ?? now)) - CLOCK_ALLOWANCE_MS);
      ({ fills, fillsTruncated } = await this.readFills(account, start, now));
    }

    const counted = new Set<string>();
    let fillCount = 0;
    let totalNotional = 0;
    let totalPnl = 0;
    for (const { entry, result } of linked) {
      for (const order of result.orders) {
        order.fills = fills
          .filter((fill) => fill.oid === order.oid && (order.coin === undefined || fill.coin === order.coin))
          .map((fill) => ({
            oid: fill.oid,
            tid: fill.tid,
            coin: fill.coin,
            side: fill.side,
            time: fill.time,
            hash: fill.hash,
            price: finite(fill.px, "fill price"),
            size: finite(fill.sz, "fill size"),
            closedPnl: finite(fill.closedPnl, "closed PnL"),
          }))
          .sort((a, b) => a.time - b.time);
        for (const fill of order.fills) {
          order.filledSize += fill.size;
          order.filledNotionalUsd += fill.size * fill.price;
          order.closedPnl += fill.closedPnl;
        }
        if (order.filledSize > 0) {
          order.averageFillPrice = order.filledNotionalUsd / order.filledSize;
          const ref = entry.referencePrice;
          const side = order.side ?? order.fills[0]?.side;
          if (order.role === "order" && ref !== undefined && Number.isFinite(ref) && ref > 0 && side) {
            const difference = side === "B" ? order.averageFillPrice - ref : ref - order.averageFillPrice;
            order.slippageBps = Math.round((difference / ref) * 10000 * 100) / 100;
          }
        }
        for (const fill of order.fills) {
          const key = JSON.stringify([fill.coin, fill.tid, fill.oid, fill.time]);
          if (counted.has(key)) continue;
          counted.add(key);
          fillCount++;
          totalNotional += fill.size * fill.price;
          totalPnl += fill.closedPnl;
        }
      }
    }

    const normalise = (value: number): number => Number(value.toPrecision(15));
    for (const { result } of linked) {
      for (const order of result.orders) {
        order.filledSize = normalise(order.filledSize);
        order.filledNotionalUsd = normalise(order.filledNotionalUsd);
        order.closedPnl = normalise(order.closedPnl);
        if (order.averageFillPrice !== null) order.averageFillPrice = normalise(order.averageFillPrice);
      }
    }

    return {
      generatedAt: new Date(now).toISOString(),
      network,
      account,
      fillsTruncated,
      summary: {
        alerts: entries.length,
        reconciled: linked.length,
        skipped: entries.length - linked.length,
        fillCount,
        filledNotionalUsd: normalise(totalNotional),
        closedPnl: normalise(totalPnl),
      },
      alerts: working.map((item) => item.result),
    };
  }

  private async readFills(
    account: string,
    startTime: number,
    endTime: number,
  ): Promise<{ fills: UserFill[]; fillsTruncated: boolean }> {
    const unique = new Map<string, UserFill>();
    let cursor = startTime;
    let truncated = false;
    for (let pageNumber = 0; pageNumber < MAX_FILL_PAGES; pageNumber++) {
      const page = await this.client.getUserFillsByTime({
        user: account,
        startTime: cursor,
        endTime,
        aggregateByTime: false,
      });
      let added = 0;
      let last = cursor;
      for (const fill of page) {
        const key = JSON.stringify([fill.coin, fill.tid, fill.oid, fill.time]);
        if (!unique.has(key)) {
          unique.set(key, fill);
          added++;
        }
        last = Math.max(last, fill.time);
      }
      if (page.length < FILL_PAGE_SIZE) return { fills: [...unique.values()], fillsTruncated: truncated };
      if (added === 0 || last <= cursor) {
        truncated = true;
        cursor = Math.max(cursor, last) + 1;
      } else {
        cursor = last;
      }
    }
    return { fills: [...unique.values()], fillsTruncated: true };
  }
}
