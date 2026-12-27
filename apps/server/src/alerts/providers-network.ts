import dns from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export interface DeliveryResult {
  ok: boolean;
  retryable: boolean;
  code: string;
  retryAfterMs?: number;
}

export interface HttpMessage {
  url: string;
  headers?: Record<string, string>;
  body: string;
  accepts?: (reply: Record<string, unknown>) => boolean;
}

class UnsafeTarget extends Error { }

function isPublic(address: string): boolean {
  if (!isIP(address) || address.includes("%") || address === "168.63.129.16") return false;
  const parsed = ipaddr.parse(address);
  // Reject mapped, translation, documentation and special-use ranges, even for
  // a DNS name that *also* has a public address.
  return parsed.range() === "unicast" &&
    (parsed.kind() === "ipv4" || parsed.match(ipaddr.IPv6.parseCIDR("2000::/3")));
}

export function validHost(host: string): boolean {
  if (isIP(host)) return isPublic(host);
  return host.length <= 253 && host.includes(".") &&
    !/\.(?:localhost|local|internal|home\.arpa)$/i.test(host) &&
    host.split(".").every(part => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(part));
}

function hostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

export function validUrl(value: string): boolean {
  if (!URL.canParse(value) || /[\s\\\x00-\x1f]/.test(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.port && !url.username && !url.password &&
    !url.hash && validHost(hostname(url));
}

export async function resolveTarget(host: string, signal: AbortSignal): Promise<string> {
  if (!validHost(host)) throw new UnsafeTarget();
  if (isIP(host)) return host;
  const addresses = await dns.lookup(host, { all: true });
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(entry => !isPublic(entry.address))) throw new UnsafeTarget();
  return (addresses.find(entry => entry.family === 4) ?? addresses[0]).address;
}

function httpResult(status: number, retryAfter?: string): DeliveryResult {
  const result: DeliveryResult = {
    ok: status >= 200 && status < 300,
    retryable: status === 408 || status === 429 || status >= 500,
    code: `http_${status}`
  };
  if (result.retryable && retryAfter) {
    const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    if (delay > 0) result.retryAfterMs = Math.min(delay, 2 * 60 * 60 * 1000);
  }
  return result;
}

export async function postMessage(message: HttpMessage, signal: AbortSignal): Promise<DeliveryResult> {
  if (!validUrl(message.url)) throw new UnsafeTarget();
  const url = new URL(message.url);
  const host = hostname(url);
  const address = await resolveTarget(host, signal);
  return new Promise((resolve, reject) => {
    // Connect directly to the vetted address. Preserve SNI, certificate
    // verification and Host without any second DNS lookup, proxy or redirect.
    const req = https.request({
      method: "POST",
      hostname: address,
      servername: isIP(host) ? undefined : host,
      path: url.pathname + url.search,
      agent: false,
      signal,
      rejectUnauthorized: true,
      headers: { ...message.headers, Host: url.host, "Content-Length": Buffer.byteLength(message.body) }
    }, response => {
      const result = httpResult(response.statusCode ?? 500, response.headers["retry-after"]);
      response.on("error", reject);
      if (!result.ok || !message.accepts) {
        resolve(result);
        response.destroy();
        return;
      }
      const accepts = message.accepts;
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 * 1024) {
          resolve({ ok: false, retryable: false, code: "oversized_response" });
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        try {
          if (accepts(JSON.parse(Buffer.concat(chunks).toString("utf8")))) return resolve(result);
        } catch { /* Never propagate third-party payloads to logs or delivery records. */ }
        resolve({ ok: false, retryable: false, code: "provider_rejected" });
      });
    });
    req.on("error", reject);
    req.end(message.body);
  });
}

export function deliveryFailure(error: unknown): DeliveryResult {
  if (error instanceof UnsafeTarget) return { ok: false, retryable: false, code: "unsafe_target" };
  const { code, originalCode, responseCode } = (error ?? {}) as {
    code?: string;
    originalCode?: string;
    responseCode?: number;
  };
  if (typeof responseCode === "number" && responseCode >= 400 && responseCode < 600) {
    return { ok: false, retryable: responseCode < 500, code: `smtp_${responseCode}` };
  }
  // Nodemailer wraps TLS socket failures as ESOCKET and retains the original
  // Node error code separately. Never persist a server-supplied error message.
  const permanent = /TLS|SSL|CERT|SELF_SIGNED|UNABLE_TO_VERIFY|EAUTH/;
  if (permanent.test(code ?? "") || permanent.test(originalCode ?? "")) {
    return { ok: false, retryable: false, code: "tls_or_auth_failure" };
  }
  return { ok: false, retryable: true, code: "transport_error" };
}
