import type { ProtectiveExit } from "./bracket.js";
import type { PositionExecution } from "./executor.js";

import { createReadStream } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

export interface RecordedOrder {
  oid: number;
  role: "order" | "protection";
}

export interface AlertLogEntry {
  id?: string;
  ts: string;
  event:
    | "webhook_executed"
    | "webhook_duplicate"
    | "webhook_guardrail_rejected"
    | "webhook_failed"
    | "webhook_auth_rejected"
    | "webhook_invalid_payload";
  clientIp: string;
  statusCode: number;
  action?: string;
  symbol?: string;
  alertId?: string;
  dedupeKey?: string;
  dryRun?: boolean;
  network?: "testnet" | "mainnet";
  account?: string;
  orders?: RecordedOrder[];
  clientOrderId?: string;
  referencePrice?: number;
  estimatedNotionalUsd?: number;
  vwapFillPrice?: number;
  spreadBps?: number;
  estimatedSlippageBps?: number;
  protectiveExits?: ProtectiveExit[];
  position?: PositionExecution;
  warnings?: string[];
  code?: string;
  error?: string;
}

export const ALERT_EVENTS: readonly AlertLogEntry["event"][] = [
  "webhook_executed",
  "webhook_duplicate",
  "webhook_guardrail_rejected",
  "webhook_failed",
  "webhook_auth_rejected",
  "webhook_invalid_payload",
];

export interface AlertHistoryQuery {
  limit?: number;
  offset?: number;
  symbol?: string;
  alertId?: string;
  id?: string;
  event?: AlertLogEntry["event"];
  mode?: "live" | "dry-run";
  from?: number;
  to?: number;
}

export interface AlertHistoryPage {
  entries: (AlertLogEntry & { id: string })[];
  total: number;
  limit: number;
  offset: number;
  nextOffset: number | null;
  malformedLines: number;
  source: "file" | "memory";
}

export class AlertHistoryQueryError extends Error {}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseHistoryTime(value: string, name: string): number {
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const time = Date.parse(`${text}T00:00:00.000Z`);
    if (Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === text) return time;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(text)) {
    const time = Date.parse(text);
    const day = text.slice(0, 10);
    const dayTime = Date.parse(`${day}T00:00:00.000Z`);
    if (Number.isFinite(time) && Number.isFinite(dayTime) && new Date(dayTime).toISOString().slice(0, 10) === day) {
      return time;
    }
  }
  throw new AlertHistoryQueryError(`${name} must be a UTC date (YYYY-MM-DD) or an ISO 8601 timestamp with a time zone.`);
}

export function parseAlertHistoryQuery(
  params: URLSearchParams,
  options: { defaultLimit?: number; maxLimit?: number; extra?: readonly string[] } = {},
): AlertHistoryQuery {
  const allowed = new Set(["limit", "offset", "symbol", "alertId", "event", "mode", "from", "to", ...(options.extra ?? [])]);
  for (const key of params.keys()) {
    if (!allowed.has(key)) throw new AlertHistoryQueryError(`Unknown query parameter "${key}".`);
    if (params.getAll(key).length > 1) throw new AlertHistoryQueryError(`Duplicate query parameter "${key}".`);
  }
  const maxLimit = options.maxLimit ?? 200;
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = params.get(name);
    if (raw === null) return fallback;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) {
      throw new AlertHistoryQueryError(`${name} must be an integer between ${min} and ${max}.`);
    }
    return n;
  };
  const query: AlertHistoryQuery = {
    limit: integer("limit", options.defaultLimit ?? 50, 1, maxLimit),
    offset: integer("offset", 0, 0, 5000),
  };
  for (const key of ["symbol", "alertId"] as const) {
    const value = params.get(key);
    if (value !== null) {
      if (!value.trim() || value.length > 256) {
        throw new AlertHistoryQueryError(`${key} must contain between 1 and 256 characters.`);
      }
      query[key] = value.trim();
    }
  }
  const event = params.get("event");
  if (event !== null) {
    const found = ALERT_EVENTS.find((item) => item === event);
    if (!found) throw new AlertHistoryQueryError(`event must be one of: ${ALERT_EVENTS.join(", ")}.`);
    query.event = found;
  }
  const mode = params.get("mode");
  if (mode !== null) {
    if (mode !== "live" && mode !== "dry-run") {
      throw new AlertHistoryQueryError("mode must be live or dry-run.");
    }
    query.mode = mode;
  }
  const from = params.get("from");
  const to = params.get("to");
  if (from !== null) query.from = parseHistoryTime(from, "from");
  if (to !== null) query.to = parseHistoryTime(to, "to");
  if (query.from !== undefined && query.to !== undefined && query.from >= query.to) {
    throw new AlertHistoryQueryError("from must be earlier than to.");
  }
  return query;
}

function matches(entry: AlertLogEntry, query: AlertHistoryQuery): boolean {
  if (query.id !== undefined && entry.id !== query.id) return false;
  if (query.symbol !== undefined && entry.symbol?.toUpperCase() !== query.symbol.toUpperCase()) return false;
  if (query.alertId !== undefined && entry.alertId !== query.alertId) return false;
  if (query.event !== undefined && entry.event !== query.event) return false;
  if (query.mode === "live" && entry.dryRun !== false) return false;
  if (query.mode === "dry-run" && entry.dryRun !== true) return false;
  const time = Date.parse(entry.ts);
  if (query.from !== undefined && !(time >= query.from)) return false;
  if (query.to !== undefined && !(time < query.to)) return false;
  return true;
}

const MEMORY_HISTORY_LIMIT = 500;

export class AlertLogger {
  private readonly filePath?: string;
  private readonly context: Pick<AlertLogEntry, "dryRun" | "network" | "account">;
  private dirPrepared = false;
  private readonly memory: (AlertLogEntry & { id: string })[] = [];
  private writes: Promise<void> = Promise.resolve();

  constructor(filePath?: string, context: Pick<AlertLogEntry, "dryRun" | "network" | "account"> = {}) {
    this.filePath = filePath;
    this.context = context;
  }

  async log(entry: AlertLogEntry): Promise<string> {
    const record = { ...this.context, ...entry, id: entry.id ?? randomUUID() };
    this.memory.push(record);
    if (this.memory.length > MEMORY_HISTORY_LIMIT) this.memory.shift();
    const filePath = this.filePath;
    if (!filePath) return record.id;
    const write = this.writes.then(async () => {
      try {
        if (!this.dirPrepared) {
          await mkdir(dirname(filePath), { recursive: true });
          this.dirPrepared = true;
        }
        await appendFile(filePath, `${JSON.stringify(record)}\n`, "utf8");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          JSON.stringify({
            ts: new Date().toISOString(),
            event: "alert_log_write_failed",
            filePath,
            error: message,
          }),
        );
      }
    });
    this.writes = write;
    await write;
    return record.id;
  }

  async query(query: AlertHistoryQuery = {}): Promise<AlertHistoryPage> {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    if (
      !Number.isSafeInteger(limit) || limit < 1 || limit > 200 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > 5000
    ) {
      throw new AlertHistoryQueryError("limit must be 1 to 200 and offset must be 0 to 5000.");
    }
    const capacity = limit + offset;
    let recent: (AlertLogEntry & { id: string })[] = [];
    let total = 0;
    let malformedLines = 0;
    const accept = (entry: AlertLogEntry & { id: string }) => {
      if (!matches(entry, query)) return;
      total++;
      recent.push(entry);
      if (recent.length > capacity * 2) recent = recent.slice(-capacity);
    };

    if (this.filePath) {
      await this.writes;
      const input = createReadStream(this.filePath, { encoding: "utf8" });
      const reader = createInterface({ input, crlfDelay: Infinity });
      try {
        let lineNumber = 0;
        for await (const line of reader) {
          lineNumber++;
          if (!line.trim()) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            malformedLines++;
            continue;
          }
          if (
            !isObject(parsed) ||
            typeof parsed.ts !== "string" ||
            !Number.isFinite(Date.parse(parsed.ts)) ||
            !ALERT_EVENTS.some((event) => event === parsed.event)
          ) {
            malformedLines++;
            continue;
          }
          const entry = parsed as unknown as AlertLogEntry;
          const id =
            typeof entry.id === "string" && entry.id.length > 0
              ? entry.id
              : `legacy-${lineNumber}-${createHash("sha256").update(line).digest("hex").slice(0, 16)}`;
          accept({ ...entry, id });
        }
      } catch (err) {
        if (!(isObject(err) && err.code === "ENOENT")) throw err;
      } finally {
        reader.close();
        input.destroy();
      }
    } else {
      for (const entry of this.memory) accept(entry);
    }

    const newest = recent.reverse();
    const entries = newest.slice(offset, offset + limit);
    return {
      entries,
      total,
      limit,
      offset,
      nextOffset: offset + entries.length < total ? offset + entries.length : null,
      malformedLines,
      source: this.filePath ? "file" : "memory",
    };
  }
}

export function historyToCsv(rows: readonly Record<string, unknown>[], columns: readonly string[]): string {
  const cell = (value: unknown): string => {
    if (value === undefined || value === null) return "";
    let text = String(value);
    if (typeof value === "string" && /^[\s]*[=+@-]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  };
  return [
    columns.map((column) => cell(column)).join(","),
    ...rows.map((row) => columns.map((column) => cell(row[column])).join(",")),
  ].join("\n") + "\n";
}
