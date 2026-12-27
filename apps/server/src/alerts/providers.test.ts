import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import https from "node:https";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import nodemailer from "nodemailer";
import { sealConfig, sendNotification, type NotificationPayload, type ProviderKind } from "./providers.js";
import { deliveryFailure } from "./providers-network.js";

const key = randomBytes(32).toString("base64");
const url = "https://receiver.example.org/alerts";
const timestamp = "2026-01-02T03:04:05.000Z";
const payload: NotificationPayload = {
  timestamp, event: "firing", deliveryId: "delivery-1", sourceName: "Backup jobs",
  incident: {
    incidentId: "test", sourceId: "source", key: null, deviceId: "private-host",
    service: "backup", environment: "test", severity: "error", status: "firing",
    title: "job failed\r\nother line", description: "retry needed", occurrenceCount: 1,
    firstFiredAt: timestamp, lastSeenAt: timestamp, lastChangedAt: timestamp, expiresAt: null,
    resolvedAt: null, resolution: null, resolutionReason: null, acknowledged: false,
    acknowledgedAt: null, acknowledgedUntil: null, ackComment: null, silenced: false, revision: 1,
    notificationIntent: { notify: true, notifyOn: ["firing"], routeTags: [] },
    labels: { name: "private-label" }, annotations: {}, links: []
  }
};

function send(kind: ProviderKind, config: unknown, timeoutMs = 1000) {
  return sendNotification({ kind, sealed: sealConfig(kind, config, key) }, payload, key, timeoutMs);
}

function mockPost(t: TestContext) {
  const captured = {
    status: 200, reply: "", retryAfter: "", body: "", headers: {} as Record<string, string>,
    address: "", servername: "", path: "", count: 0
  };
  t.mock.method(https, "request", (options: https.RequestOptions, respond: (stream: PassThrough) => void) => {
    captured.address = String(options.hostname);
    captured.servername = String(options.servername);
    captured.headers = options.headers as Record<string, string>;
    captured.path = String(options.path);
    captured.count++;
    return Object.assign(new EventEmitter(), {
      end(body: string) {
        captured.body = body;
        const response = Object.assign(new PassThrough(), {
          statusCode: captured.status, headers: { "retry-after": captured.retryAfter }
        });
        respond(response);
        response.end(captured.reply);
      }
    });
  });
  return captured;
}

const publicAnswer = [{ address: "8.8.8.8", family: 4 }];

test("reject non-public or ambiguous webhook destinations and arbitrary headers", () => {
  for (const unsafe of [
    "http://example.org", "https://example.org:8080", "https://user@example.org", "https://localhost",
    "https://127.1", "https://0x7f000001", "https://2130706433", "https://169.254.169.254",
    "https://192.168.5.4", "https://198.18.0.1", "https://192.0.2.1", "https://100.64.0.0",
    "https://[::ffff:7f00:1]", "https://[fe80::a]", "https://[fc00::1]", "https://[2001:db8::1]",
    "https://[64:ff9b::7f00:1]", "https://[2002:7f00:1::]", "https://[::1]", "https://[::]"
  ]) {
    assert.throws(() => sealConfig("webhook", { url: unsafe }, key), /invalid_channel_config/);
  }
  assert.throws(() => sealConfig("webhook", { url, headers: {} }, key));
});

test("channel encryption requires a key and authenticates ciphertext and provider", async () => {
  assert.throws(() => sealConfig("webhook", { url }, ""));
  const sealed = sealConfig("webhook", { url }, key);
  assert.notEqual(sealed, sealConfig("webhook", { url }, key));
  assert.equal(sealed.includes(url), false);
  for (const channel of [
    { kind: "webhook", sealed: sealed.slice(0, -4) },
    { kind: "wecom", sealed }
  ] as const) {
    assert.deepEqual(await sendNotification(channel, payload, key, 1000),
      { ok: false, retryable: false, code: "invalid_channel_config" });
  }
});

test("pin the validated IP, sign only the exact body, and reject mixed DNS answers on retry", async t => {
  const calls = mockPost(t);
  let mixed = false;
  t.mock.method(dns, "lookup", async () => mixed ? [...publicAnswer, { address: "10.0.0.1", family: 4 }] : publicAnswer);
  const signingSecret = randomBytes(24).toString("hex");
  assert.equal((await send("webhook", { url, signingSecret })).ok, true);
  assert.equal(calls.address, "8.8.8.8");
  assert.equal(calls.servername, "receiver.example.org");
  assert.equal(calls.headers.Host, calls.servername);
  const seconds = Date.parse(timestamp) / 1000;
  const expected = createHmac("sha256", signingSecret).update(seconds + "." + calls.body).digest("hex");
  assert.equal(calls.headers["X-Guanlan-Signature"], "v1=" + expected);
  assert.equal(calls.headers["X-Guanlan-Delivery-Id"], payload.deliveryId);
  const data = JSON.parse(calls.body);
  assert.equal(data.incident.id, payload.incident.incidentId);
  assert.equal(data.source.name, payload.sourceName);
  assert.equal(calls.body.includes("private-"), false);
  mixed = true;
  assert.deepEqual(await send("webhook", { url }), { ok: false, retryable: false, code: "unsafe_target" });
  assert.equal(calls.count, 1);
});

test("do not follow redirects, trust response content, or retry permanent errors", async t => {
  const calls = mockPost(t);
  t.mock.method(dns, "lookup", async () => publicAnswer);
  for (const status of [301, 307, 400, 401, 403, 408, 429, 500, 503]) {
    calls.status = status;
    calls.retryAfter = status === 429 ? "35" : "";
    const result = await send("webhook", { url });
    assert.equal(result.ok, false);
    assert.equal(result.retryable, [408, 429, 500, 503].includes(status));
    if (status === 429) assert.equal(result.retryAfterMs, 35_000);
  }
  assert.equal(calls.count, 9);
  calls.status = 200;
  calls.reply = "a".repeat(65537);
  assert.equal((await send("bark", { deviceKey: randomBytes(20).toString("hex") })).code, "oversized_response");
  assert.equal(deliveryFailure({ code: "ERR_TLS_CERT_ALTNAME_INVALID" }).retryable, false);
  assert.equal(deliveryFailure({ code: "ESOCKET", originalCode: "CERT_HAS_EXPIRED" }).retryable, false);
  assert.equal(deliveryFailure({ code: "EAI_AGAIN" }).retryable, true);
});

test("timeout includes DNS and late resolution cannot start a send", async t => {
  const calls = mockPost(t);
  let finish!: () => void;
  const blocked = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(dns, "lookup", async () => { await blocked; return publicAnswer; });
  assert.equal((await send("webhook", { url }, 5)).code, "timeout");
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.count, 0);
});

test("provider templates and remote acknowledgments", async t => {
  const calls = mockPost(t);
  t.mock.method(dns, "lookup", async () => publicAnswer);
  const botToken = "1:" + randomBytes(20).toString("hex");
  calls.reply = JSON.stringify({ ok: true });
  assert.equal((await send("telegram", { botToken, chatId: "1" })).ok, true);
  assert.equal(calls.servername, "api.telegram.org");
  assert.equal(JSON.parse(calls.body).chat_id, "1");
  calls.reply = JSON.stringify({ code: 200 });
  assert.equal((await send("bark", { deviceKey: randomBytes(20).toString("hex") })).ok, true);
  assert.equal(calls.path, "/push");
  assert.equal((await send("ntfy", { url })).ok, true);
  assert.match(calls.body, /retry needed/);
  for (const kind of ["wecom", "feishu", "dingtalk"] as const) {
    calls.reply = "{}";
    assert.equal((await send(kind, { url })).ok, false);
    calls.reply = JSON.stringify(kind === "feishu" ? { code: 0 } : { errcode: 0 });
    assert.equal((await send(kind, { url })).ok, true);
    assert.match(calls.body, /retry needed/);
  }
});

test("SMTP pins the server, requires TLS, hides recipients and prevents header injection", async t => {
  const config = {
    host: "smtp.example.org", user: "test", password: randomBytes(20).toString("hex"),
    from: "sender@example.org", to: ["receiver@example.org"]
  };
  assert.throws(() => sealConfig("smtp", { ...config, port: 25 }, key));
  assert.throws(() => sealConfig("smtp", { ...config, from: config.from + "\r\nCc: test@example.org" }, key));
  t.mock.method(dns, "lookup", async () => publicAnswer);
  t.mock.method(nodemailer, "createTransport", (options: {
    host: string; secure: boolean; port: number;
    requireTLS: boolean; tls: { servername: string; rejectUnauthorized: boolean; };
  }) => {
    assert.equal(options.host, publicAnswer[0].address);
    assert.equal(options.secure, options.port === 465);
    assert.equal(options.requireTLS, true);
    assert.equal(options.tls.servername, config.host);
    assert.equal(options.tls.rejectUnauthorized, true);
    return {
      async sendMail(mail: { subject: string; bcc: string[]; }) {
        assert.doesNotMatch(mail.subject, /[\r\n]/);
        assert.deepEqual(mail.bcc, config.to);
        return { rejected: [] };
      },
      close() { }
    };
  });
  for (const port of [465, 587]) assert.equal((await send("smtp", { ...config, port })).ok, true);
  assert.equal(deliveryFailure({ responseCode: 451 }).retryable, true);
  assert.equal(deliveryFailure({ responseCode: 550 }).retryable, false);
});
