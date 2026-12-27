import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { AlertIncident } from "@dsc/shared";
import nodemailer from "nodemailer";
import { z } from "zod";
import {
  deliveryFailure, postMessage, resolveTarget, validHost, validUrl,
  type DeliveryResult, type HttpMessage
} from "./providers-network.js";

export const providerKinds = ["webhook", "telegram", "bark", "ntfy", "smtp", "wecom", "feishu", "dingtalk"] as const;
export type ProviderKind = typeof providerKinds[number];

export interface NotificationPayload {
  deliveryId: string;
  event: string;
  timestamp: string;
  sourceName?: string;
  incident: AlertIncident;
}

const endpoint = z.string().max(2048).refine(validUrl);
const secret = z.string().min(1).max(2048).regex(/^[^\x00-\x1f\x7f]+$/);
const mailbox = z.email().max(254);
const robot = z.strictObject({ url: endpoint });
const schemas = {
  webhook: z.strictObject({
    url: endpoint, signingSecret: secret.min(16).optional(),
    include: z.array(z.enum(["deviceId", "labels", "annotations", "links"])).max(4).optional()
  }),
  telegram: z.strictObject({
    botToken: z.string().max(256).regex(/^\d+:[\w-]+$/),
    chatId: z.string().max(128).regex(/^(?:-?\d+|@[\w]+)$/)
  }),
  bark: z.strictObject({ deviceKey: secret, url: endpoint.default("https://api.day.app/push") }),
  ntfy: z.strictObject({
    url: endpoint.refine(value => URL.canParse(value) && new URL(value).pathname.length > 1),
    token: z.string().min(1).max(2048).regex(/^[\x21-\x7e]+$/).optional()
  }),
  smtp: z.strictObject({
    host: z.string().refine(host => !isIP(host) && validHost(host)),
    port: z.union([z.literal(465), z.literal(587)]).default(465),
    user: secret, password: secret, from: mailbox, to: z.array(mailbox).min(1).max(32)
  }),
  wecom: robot,
  feishu: robot,
  dingtalk: robot
} satisfies Record<ProviderKind, z.ZodType>;

type Channel = {
  [K in ProviderKind]: { kind: K; config: z.infer<typeof schemas[K]>; }
}[ProviderKind];

function keyBytes(encryptionKey: string): Buffer {
  const key = Buffer.from(encryptionKey, "base64");
  if (key.length !== 32 || key.toString("base64") !== encryptionKey) throw new Error("invalid_encryption_key");
  return key;
}

export function sealConfig(kind: ProviderKind, input: unknown, encryptionKey: string): string {
  const key = keyBytes(encryptionKey);
  const parsed = schemas[kind].safeParse(input);
  if (!parsed.success) throw new Error("invalid_channel_config");
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`guanlan:v1:${kind}`));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(parsed.data)), cipher.final()]);
  return "v1." + Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
}

function openConfig(kind: ProviderKind, sealed: string, encryptionKey: string): Channel {
  if (!sealed.startsWith("v1.")) throw new Error("unknown_channel_version");
  const bytes = Buffer.from(sealed.slice(3), "base64url");
  const decipher = createDecipheriv("aes-256-gcm", keyBytes(encryptionKey), bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(`guanlan:v1:${kind}`));
  decipher.setAuthTag(bytes.subarray(12, 28));
  const json = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
  return { kind, config: schemas[kind].parse(JSON.parse(json.toString())) } as Channel;
}

const jsonHeaders = { "Content-Type": "application/json" };

function webhook(config: z.infer<typeof schemas.webhook>, message: NotificationPayload): HttpMessage {
  const { incident, event, deliveryId, timestamp, sourceName } = message;
  const { incidentId, status, severity, service, environment, title, description,
    occurrenceCount, firstFiredAt, resolvedAt } = incident;
  const body = JSON.stringify({
    schemaVersion: 1, deliveryId, event, sentAt: timestamp,
    source: { name: sourceName ?? service },
    incident: {
      id: incidentId, status, severity, service, environment, title, description,
      occurrenceCount, firstFiredAt, resolvedAt,
      ...Object.fromEntries((config.include ?? []).map(key => [key, incident[key]]))
    }
  });
  const seconds = String(Math.floor(Date.parse(timestamp) / 1000));
  const headers: Record<string, string> = {
    ...jsonHeaders,
    "X-Guanlan-Event": event,
    "X-Guanlan-Delivery-Id": deliveryId,
    "X-Guanlan-Timestamp": seconds
  };
  if (config.signingSecret) {
    const signature = createHmac("sha256", config.signingSecret).update(seconds + "." + body).digest("hex");
    headers["X-Guanlan-Signature"] = "v1=" + signature;
  }
  return { url: config.url, headers, body };
}

// Robot adapters only format data and classify acknowledgments. Every provider
// uses the same destination policy, time budget and bounded response reader.
export interface RobotAdapter {
  body(text: string): object;
  accepts(reply: Record<string, unknown>): boolean;
}

const robotAdapters: Record<"wecom" | "feishu" | "dingtalk", RobotAdapter> = {
  wecom: {
    body: content => ({ msgtype: "text", text: { content } }),
    accepts: reply => reply.errcode === 0
  },
  feishu: {
    body: text => ({ msg_type: "text", content: { text } }),
    accepts: reply => (reply.code ?? reply.StatusCode) === 0
  },
  dingtalk: {
    body: content => ({ msgtype: "text", text: { content } }),
    accepts: reply => reply.errcode === 0
  }
};

function clip(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  return Buffer.from(text).subarray(0, maxBytes - 3).toString().replace(/\ufffd$/, "") + "…";
}

function formatText(message: NotificationPayload) {
  const { severity, title, environment, service, description, resolution } = message.incident;
  const subject = `[${message.event} · ${severity}] ${title}`.replace(/[\x00-\x1f\x7f]/g, " ");
  const details = [`${service} / ${environment}`, resolution, description, message.timestamp].filter(Boolean).join("\n");
  return { subject, details, text: subject + "\n" + details };
}

function formatHttp(channel: Exclude<Channel, { kind: "smtp"; }>, message: NotificationPayload): HttpMessage {
  const { subject, details, text } = formatText(message);
  switch (channel.kind) {
    case "webhook":
      return webhook(channel.config, message);
    case "telegram":
      return {
        url: `https://api.telegram.org/bot${channel.config.botToken}/sendMessage`,
        headers: jsonHeaders,
        body: JSON.stringify({ chat_id: channel.config.chatId, text: clip(text, 4096), disable_web_page_preview: true }),
        accepts: reply => reply.ok === true
      };
    case "bark":
      return {
        url: channel.config.url, headers: jsonHeaders,
        body: JSON.stringify({ device_key: channel.config.deviceKey, title: subject, body: clip(details, 2048) }),
        accepts: reply => reply.code === 200
      };
    case "ntfy":
      return {
        url: channel.config.url, body: clip(text, 4096),
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          ...(channel.config.token ? { Authorization: "Bearer " + channel.config.token } : {})
        }
      };
    default: {
      const adapter = robotAdapters[channel.kind];
      return {
        url: channel.config.url, headers: jsonHeaders,
        body: JSON.stringify(adapter.body(clip(text, 2048))), accepts: adapter.accepts
      };
    }
  }
}

async function sendMail(config: z.infer<typeof schemas.smtp>, message: NotificationPayload,
  signal: AbortSignal): Promise<DeliveryResult> {
  const address = await resolveTarget(config.host, signal);
  const transport = nodemailer.createTransport({
    host: address, port: config.port, name: "guanlan.invalid",
    secure: config.port === 465, requireTLS: true,
    tls: { servername: config.host, rejectUnauthorized: true, minVersion: "TLSv1.2" },
    auth: { user: config.user, pass: config.password },
    disableFileAccess: true, disableUrlAccess: true
  });
  const { subject, details } = formatText(message);
  try {
    const result = await transport.sendMail({
      from: config.from, bcc: config.to, subject, text: details, signal,
      messageId: `<${message.deliveryId}@guanlan.invalid>`
    });
    if (result.rejected.length) return { ok: false, retryable: false, code: "smtp_partial" };
    return { ok: true, retryable: false, code: "smtp_accepted" };
  } finally {
    transport.close();
  }
}

export async function sendNotification(
  channel: { kind: ProviderKind; sealed: string; },
  payload: NotificationPayload, encryptionKey: string, timeoutMs: number
): Promise<DeliveryResult> {
  let opened: Channel;
  try {
    opened = openConfig(channel.kind, channel.sealed, encryptionKey);
  } catch {
    return { ok: false, retryable: false, code: "invalid_channel_config" };
  }
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // dns.lookup cannot be aborted, so bound the entire operation and also
    // check the signal after resolution before opening a socket.
    return await Promise.race([
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
      opened.kind === "smtp"
        ? sendMail(opened.config, payload, signal)
        : postMessage(formatHttp(opened, payload), signal)
    ]);
  } catch (error) {
    return signal.aborted ? { ok: false, retryable: true, code: "timeout" } : deliveryFailure(error);
  } finally {
    clearTimeout(timer);
  }
}
