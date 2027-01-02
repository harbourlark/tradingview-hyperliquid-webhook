import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { verifySecret } from "./auth.js";
import type { ServerConfig } from "./config.js";
import type { AlertLogEntry, RecordedOrder } from "./logger.js";

export const NOTIFICATION_EVENTS = [
  "webhook_executed",
  "webhook_failed",
  "webhook_guardrail_rejected",
  "webhook_invalid_payload",
  "webhook_duplicate",
] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];
export type NotificationChannel = "discord" | "slack" | "telegram" | "webhook";

export interface NotificationConfig {
  discordWebhookUrl?: string;
  slackWebhookUrl?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  events: NotificationEvent[];
  includeDryRun: boolean;
  maxAttempts: number;
  timeoutMs: number;
}

export interface NotificationRecord {
  id: string;
  event: NotificationEvent;
  ts: string;
  statusCode: number;
  network: "testnet" | "mainnet";
  dryRun: boolean;
  action?: string;
  symbol?: string;
  alertId?: string;
  clientOrderId?: string;
  orders?: RecordedOrder[];
  estimatedNotionalUsd?: number;
  vwapFillPrice?: number;
  estimatedSlippageBps?: number;
  warnings?: string[];
  code?: string;
  error?: string;
}

export interface NotificationDelivery {
  id: string;
  channel: NotificationChannel;
  status: "queued" | "sending" | "delivered" | "failed";
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  notification: NotificationRecord;
}

function get(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name]?.trim() || undefined;
}

function validateUrl(value: string, name: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTPS URL.`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.hash) {
    throw new Error(`${name} must be an HTTPS URL without credentials in the authority or a fragment. HTTP is allowed only for loopback receivers.`);
  }
  return url.toString();
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = get(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function loadNotificationConfig(env: NodeJS.ProcessEnv = process.env): NotificationConfig | undefined {
  const fields = {
    discordWebhookUrl: ["NOTIFY_DISCORD_WEBHOOK_URL", get(env, "NOTIFY_DISCORD_WEBHOOK_URL")],
    slackWebhookUrl: ["NOTIFY_SLACK_WEBHOOK_URL", get(env, "NOTIFY_SLACK_WEBHOOK_URL")],
    webhookUrl: ["NOTIFY_WEBHOOK_URL", get(env, "NOTIFY_WEBHOOK_URL")],
  } as const;
  const urls: Partial<Record<keyof typeof fields, string>> = {};
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
    const [name, value] = fields[key];
    if (value) urls[key] = validateUrl(value, name);
  }
  const telegramBotToken = get(env, "NOTIFY_TELEGRAM_BOT_TOKEN");
  const telegramChatId = get(env, "NOTIFY_TELEGRAM_CHAT_ID");
  if (Boolean(telegramBotToken) !== Boolean(telegramChatId)) {
    throw new Error("NOTIFY_TELEGRAM_BOT_TOKEN and NOTIFY_TELEGRAM_CHAT_ID must be set together.");
  }
  if (telegramBotToken && !/^\d+:[A-Za-z0-9_-]+$/.test(telegramBotToken)) {
    throw new Error("NOTIFY_TELEGRAM_BOT_TOKEN has an invalid format.");
  }
  if (telegramChatId && !/^(-?\d+|@[A-Za-z0-9_]+)$/.test(telegramChatId)) {
    throw new Error("NOTIFY_TELEGRAM_CHAT_ID must be a numeric chat ID or an @channel name.");
  }
  const webhookSecret = get(env, "NOTIFY_WEBHOOK_SECRET");
  if (urls.webhookUrl && !webhookSecret) {
    throw new Error("NOTIFY_WEBHOOK_SECRET is required when NOTIFY_WEBHOOK_URL is set.");
  }
  if (webhookSecret && !urls.webhookUrl) {
    throw new Error("NOTIFY_WEBHOOK_URL is required when NOTIFY_WEBHOOK_SECRET is set.");
  }
  if (webhookSecret && webhookSecret.length < 16) {
    throw new Error("NOTIFY_WEBHOOK_SECRET must contain at least 16 characters.");
  }
  const rawEvents = get(env, "NOTIFY_EVENTS");
  let events: NotificationEvent[] = ["webhook_executed", "webhook_failed", "webhook_guardrail_rejected"];
  if (rawEvents) {
    events = [];
    for (const item of rawEvents.split(",").map((s) => s.trim())) {
      const event = NOTIFICATION_EVENTS.find((e) => e === item);
      if (!event) throw new Error(`NOTIFY_EVENTS must contain only: ${NOTIFICATION_EVENTS.join(", ")}.`);
      if (!events.includes(event)) events.push(event);
    }
  }
  const dry = get(env, "NOTIFY_INCLUDE_DRY_RUN")?.toLowerCase();
  if (dry !== undefined && !["true", "false", "1", "0", "yes", "no"].includes(dry)) {
    throw new Error("Invalid boolean value for NOTIFY_INCLUDE_DRY_RUN.");
  }
  const includeDryRun = dry === undefined || ["true", "1", "yes"].includes(dry);
  const maxAttempts = integer(env, "NOTIFY_MAX_ATTEMPTS", 3, 1, 5);
  const timeoutMs = integer(env, "NOTIFY_TIMEOUT_MS", 5000, 100, 30000);
  if (!urls.discordWebhookUrl && !urls.slackWebhookUrl && !urls.webhookUrl && !telegramBotToken) return undefined;
  return {
    ...urls,
    ...(telegramBotToken ? { telegramBotToken } : {}),
    ...(telegramChatId ? { telegramChatId } : {}),
    ...(webhookSecret ? { webhookSecret } : {}),
    events,
    includeDryRun,
    maxAttempts,
    timeoutMs,
  };
}

export function signNotification(body: string, timestamp: string, secret: string): string {
  return "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

export function verifyNotification(
  body: string,
  timestamp: string,
  signature: string,
  secret: string,
  options: { toleranceSeconds?: number; nowMs?: number } = {},
): boolean {
  if (!/^\d+$/.test(timestamp) || !/^sha256=[0-9a-f]{64}$/.test(signature)) return false;
  const now = options.nowMs ?? Date.now();
  if (Math.abs(now / 1000 - Number(timestamp)) > (options.toleranceSeconds ?? 300)) return false;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(signNotification(body, timestamp, secret)));
}

function truncate(text: string, length: number): string {
  return text.length > length ? text.slice(0, length - 3) + "..." : text;
}

export function formatNotification(n: NotificationRecord): string {
  const labels: Record<NotificationEvent, string> = {
    webhook_executed: n.dryRun ? "Dry-run alert processed" : "Alert processed",
    webhook_failed: "Alert failed",
    webhook_guardrail_rejected: "Alert rejected",
    webhook_invalid_payload: "Invalid alert",
    webhook_duplicate: "Duplicate alert ignored",
  };
  const lines = [
    `TradingView to Hyperliquid: ${labels[n.event]}`,
    [n.action, n.symbol].filter(Boolean).join(" "),
    `Network: ${n.network} | Mode: ${n.dryRun ? "dry run" : "live"}`,
  ];
  if (n.alertId) lines.push(`Alert: ${n.alertId}`);
  if (n.orders?.length) lines.push(`Order IDs: ${n.orders.map((o) => `${o.oid} (${o.role})`).join(", ")}`);
  if (n.estimatedNotionalUsd !== undefined) lines.push(`Estimated notional: ${n.estimatedNotionalUsd} USD`);
  if (n.vwapFillPrice !== undefined && n.vwapFillPrice !== null) lines.push(`Estimated VWAP: ${n.vwapFillPrice}`);
  if (n.error) lines.push(`Error${n.code ? ` (${n.code})` : ""}: ${n.error}`);
  if (n.warnings?.length) lines.push(`Warnings: ${n.warnings.join("; ")}`);
  lines.push(`Record ID: ${n.id}`);
  return lines.filter(Boolean).join("\n");
}

interface Destination {
  channel: NotificationChannel;
  url: string;
  queue: NotificationDelivery[];
  worker?: Promise<void>;
}

export interface NotifierOptions {
  fetch?: typeof fetch;
  retryDelayMs?: number;
  maxQueueSize?: number;
  historyLimit?: number;
}

export class AlertNotifier {
  private readonly destinations: Destination[] = [];
  private readonly history: NotificationDelivery[] = [];
  private readonly settings: NotificationConfig | undefined;
  private readonly send: typeof fetch;
  private closed = false;

  constructor(private readonly config: ServerConfig, private readonly options: NotifierOptions = {}) {
    this.settings = config.notifications;
    this.send = options.fetch ?? globalThis.fetch;
    const n = this.settings;
    if (!n) return;
    const add = (channel: NotificationChannel, url: string | undefined) => {
      if (url) this.destinations.push({ channel, url, queue: [] });
    };
    add("discord", n.discordWebhookUrl);
    add("slack", n.slackWebhookUrl);
    if (n.telegramBotToken) add("telegram", `https://api.telegram.org/bot${n.telegramBotToken}/sendMessage`);
    add("webhook", n.webhookUrl);
  }

  get enabled(): boolean {
    return this.destinations.length > 0;
  }

  private redact(value: string, limit = 1000): string {
    const n = this.settings;
    const secrets = [
      this.config.webhookSecret, this.config.auditSecret, this.config.privateKey,
      n?.discordWebhookUrl, n?.slackWebhookUrl, n?.telegramBotToken, n?.webhookUrl, n?.webhookSecret,
    ].filter((s): s is string => Boolean(s)).sort((a, b) => b.length - a.length);
    let out = value;
    for (const secret of secrets) out = out.split(secret).join("[redacted]");
    return truncate(out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ""), limit);
  }

  notify(entry: AlertLogEntry, recordId: string): void {
    const n = this.settings;
    if (!n || this.closed) return;
    const event = NOTIFICATION_EVENTS.find((e) => e === entry.event);
    if (!event || !n.events.includes(event)) return;
    const dryRun = entry.dryRun ?? this.config.dryRun;
    if (dryRun && !n.includeDryRun) return;
    const record: NotificationRecord = {
      id: recordId,
      event,
      ts: entry.ts,
      statusCode: entry.statusCode,
      network: entry.network ?? (this.config.testnet ? "testnet" : "mainnet"),
      dryRun,
    };
    if (entry.action) record.action = this.redact(entry.action, 64);
    if (entry.symbol) record.symbol = this.redact(entry.symbol, 128);
    if (entry.alertId) record.alertId = this.redact(entry.alertId, 256);
    if (entry.clientOrderId) record.clientOrderId = this.redact(entry.clientOrderId, 128);
    if (entry.orders) record.orders = entry.orders.map((o) => ({ oid: o.oid, role: o.role }));
    if (entry.estimatedNotionalUsd !== undefined) record.estimatedNotionalUsd = entry.estimatedNotionalUsd;
    if (typeof entry.vwapFillPrice === "number") record.vwapFillPrice = entry.vwapFillPrice;
    if (typeof entry.estimatedSlippageBps === "number") record.estimatedSlippageBps = entry.estimatedSlippageBps;
    if (entry.warnings?.length) record.warnings = entry.warnings.slice(0, 10).map((w) => this.redact(w, 300));
    if (entry.code) record.code = this.redact(entry.code, 128);
    if (entry.error) record.error = this.redact(entry.error);
    for (const destination of this.destinations) {
      const now = new Date().toISOString();
      const delivery: NotificationDelivery = {
        id: randomUUID(),
        channel: destination.channel,
        status: "queued",
        attempts: 0,
        createdAt: now,
        updatedAt: now,
        notification: record,
      };
      this.history.push(delivery);
      this.enqueue(destination, delivery);
    }
    this.trim();
  }

  private trim(): void {
    const limit = this.options.historyLimit ?? 200;
    let finished = this.history.filter((d) => d.status === "delivered" || d.status === "failed").length;
    for (let i = 0; i < this.history.length && finished > limit;) {
      const d = this.history[i]!;
      if (d.status === "delivered" || d.status === "failed") {
        this.history.splice(i, 1);
        finished--;
      } else i++;
    }
  }

  private enqueue(destination: Destination, delivery: NotificationDelivery): void {
    if (destination.queue.length >= (this.options.maxQueueSize ?? 100)) {
      delivery.status = "failed";
      delivery.lastError = "Notification queue is full.";
      delivery.updatedAt = new Date().toISOString();
      this.logFailure(delivery);
      return;
    }
    delivery.status = "queued";
    destination.queue.push(delivery);
    if (!destination.worker) {
      destination.worker = this.work(destination).finally(() => {
        destination.worker = undefined;
        if (destination.queue.length) this.start(destination);
      });
    }
  }

  private start(destination: Destination): void {
    destination.worker = this.work(destination).finally(() => {
      destination.worker = undefined;
      if (destination.queue.length) this.start(destination);
    });
  }

  private logFailure(d: NotificationDelivery): void {
    console.warn(JSON.stringify({
      ts: new Date().toISOString(),
      event: "notification_failed",
      deliveryId: d.id,
      recordId: d.notification.id,
      channel: d.channel,
      error: d.lastError,
    }));
  }

  private request(destination: Destination, d: NotificationDelivery): { headers: Record<string, string>; body: string } {
    const n = d.notification;
    const text = formatNotification(n);
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    let body: string;
    switch (destination.channel) {
      case "discord":
        body = JSON.stringify({ content: truncate(text, 2000), allowed_mentions: { parse: [] } });
        break;
      case "slack":
        body = JSON.stringify({
          text: truncate(text, 3000).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
        });
        break;
      case "telegram":
        body = JSON.stringify({
          chat_id: this.settings?.telegramChatId,
          text: truncate(text, 4000),
          link_preview_options: { is_disabled: true },
        });
        break;
      case "webhook": {
        body = JSON.stringify({ type: "tradingview.hyperliquid.alert", deliveryId: d.id, data: n });
        const timestamp = String(Math.floor(Date.now() / 1000));
        headers["X-TradingView-Delivery"] = d.id;
        headers["X-TradingView-Timestamp"] = timestamp;
        headers["X-TradingView-Signature"] = signNotification(body, timestamp, this.settings!.webhookSecret!);
        break;
      }
    }
    return { headers, body };
  }

  private async work(destination: Destination): Promise<void> {
    while (destination.queue.length) {
      const d = destination.queue.shift()!;
      d.status = "sending";
      d.updatedAt = new Date().toISOString();
      delete d.lastError;
      const maxAttempts = this.settings!.maxAttempts;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        d.attempts++;
        let retryable = true;
        let retryAfterMs = 0;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.settings!.timeoutMs);
        try {
          const request = this.request(destination, d);
          const response = await this.send(destination.url, {
            method: "POST",
            headers: request.headers,
            body: request.body,
            redirect: "error",
            signal: controller.signal,
          });
          let telegramFailed = false;
          if (destination.channel === "telegram" && (response.ok || response.status === 429)) {
            try {
              const result = await response.json() as { ok?: boolean; parameters?: { retry_after?: number } };
              telegramFailed = result.ok !== true;
              const retry = Number(result.parameters?.retry_after);
              if (Number.isFinite(retry) && retry > 0) retryAfterMs = retry * 1000;
              if (response.ok && telegramFailed) retryable = false;
            } catch {
              telegramFailed = response.ok;
            }
          } else {
            await response.body?.cancel().catch(() => undefined);
          }
          if (response.ok && !telegramFailed) {
            d.status = "delivered";
            delete d.lastError;
            break;
          }
          d.lastError = response.ok ? "Telegram returned an unsuccessful response." : `HTTP ${response.status}`;
          if (!response.ok) retryable = response.status === 408 || response.status === 429 || response.status >= 500;
          const header = response.headers.get("retry-after");
          if (header) {
            const seconds = Number(header);
            const value = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
            if (Number.isFinite(value) && value > 0) retryAfterMs = value;
          }
        } catch {
          d.lastError = controller.signal.aborted ? "Notification request timed out." : "Notification request failed.";
        } finally {
          clearTimeout(timer);
        }
        // A long provider-imposed delay is left for a manual retry rather than retried too early.
        if (retryAfterMs > 60000) retryable = false;
        if (!retryable || attempt === maxAttempts) break;
        const delay = Math.max(retryAfterMs, (this.options.retryDelayMs ?? 500) * 2 ** (attempt - 1));
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
      if (d.status !== "delivered") {
        d.status = "failed";
        this.logFailure(d);
      }
      d.updatedAt = new Date().toISOString();
      this.trim();
    }
  }

  list(options: { channel?: NotificationChannel; status?: NotificationDelivery["status"]; limit?: number } = {}) {
    const matching = this.history.filter((d) =>
      (!options.channel || d.channel === options.channel) &&
      (!options.status || d.status === options.status));
    return {
      enabled: this.enabled,
      channels: this.destinations.map((d) => d.channel),
      total: matching.length,
      deliveries: matching.slice().reverse().slice(0, options.limit ?? 50).map((d) => structuredClone(d)),
    };
  }

  retry(id: string): { status: number; body: object } {
    const d = this.history.find((item) => item.id === id);
    if (!d) return { status: 404, body: { ok: false, error: "Notification delivery not found." } };
    if (d.status !== "failed" || this.closed) {
      return { status: 409, body: { ok: false, error: "Only failed notification deliveries can be retried." } };
    }
    const destination = this.destinations.find((item) => item.channel === d.channel)!;
    if (destination.queue.length >= (this.options.maxQueueSize ?? 100)) {
      return { status: 503, body: { ok: false, error: "Notification queue is full." } };
    }
    delete d.lastError;
    d.updatedAt = new Date().toISOString();
    this.enqueue(destination, d);
    return { status: 202, body: { ok: true, delivery: structuredClone(d) } };
  }

  async flush(): Promise<void> {
    await Promise.all(this.destinations.map(async (d) => {
      while (d.worker) await d.worker;
    }));
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
  }
}

const notifiers = new WeakMap<object, AlertNotifier>();

export function registerNotifier(server: object, notifier: AlertNotifier): void {
  notifiers.set(server, notifier);
}

export function getNotifier(server: object): AlertNotifier | undefined {
  return notifiers.get(server);
}

export function isNotificationRoute(path: string): boolean {
  return path === "/notifications" || /^\/notifications\/[^/]+\/retry$/.test(path);
}

export function handleNotificationRequest(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  config: ServerConfig,
  notifier: AlertNotifier,
): void {
  const reply = (status: number, body: object) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
      "Cache-Control": "no-store",
    });
    res.end(text);
  };
  const secret = req.headers["x-webhook-secret"];
  if (!verifySecret(typeof secret === "string" ? secret : undefined, config.auditSecret || config.webhookSecret)) {
    reply(401, { ok: false, error: "Missing or invalid audit secret." });
    return;
  }
  if (path !== "/notifications") {
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST");
      reply(405, { ok: false, error: "Method not allowed." });
      return;
    }
    const result = notifier.retry(path.split("/")[2] ?? "");
    reply(result.status, result.body);
    return;
  }
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    reply(405, { ok: false, error: "Method not allowed." });
    return;
  }
  const params = new URL(req.url ?? "/", "http://localhost").searchParams;
  for (const key of params.keys()) {
    if (!["channel", "status", "limit"].includes(key) || params.getAll(key).length > 1) {
      reply(400, { ok: false, error: `Unsupported or repeated query parameter "${key}".` });
      return;
    }
  }
  const channel = params.get("channel");
  const channels: NotificationChannel[] = ["discord", "slack", "telegram", "webhook"];
  const selectedChannel = channels.find((c) => c === channel);
  if (channel !== null && !selectedChannel) {
    reply(400, { ok: false, error: "channel must be discord, slack, telegram or webhook." });
    return;
  }
  const status = params.get("status");
  const statuses: NotificationDelivery["status"][] = ["queued", "sending", "delivered", "failed"];
  const selectedStatus = statuses.find((s) => s === status);
  if (status !== null && !selectedStatus) {
    reply(400, { ok: false, error: "status must be queued, sending, delivered or failed." });
    return;
  }
  const limitRaw = params.get("limit") ?? "50";
  const limit = Number(limitRaw);
  if (!/^\d+$/.test(limitRaw) || limit < 1 || limit > 200) {
    reply(400, { ok: false, error: "limit must be an integer between 1 and 200." });
    return;
  }
  reply(200, {
    ok: true,
    ...notifier.list({
      ...(selectedChannel ? { channel: selectedChannel } : {}),
      ...(selectedStatus ? { status: selectedStatus } : {}),
      limit,
    }),
  });
}
