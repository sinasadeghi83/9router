// Byte-exact Cloud Code transport for the Antigravity provider.
//
// The emulated client is Google's Zed Antigravity ACP agent: Python urllib over
// HTTP/1.1 with Accept-Encoding: identity, Connection: close, the six Cloud Code
// headers in the order ccpa_client writes them, and a Google CPython/BoringSSL
// TLS ClientHello. Sending the same values through undici fetch is not enough:
// fetch rewrites the wire (lowercase names, accept-language, sec-fetch-mode,
// connection: keep-alive) and Node speaks OpenSSL TLS. This adapter owns both
// layers through wreq-js (BoringSSL, custom emulation), with a degraded undici
// fallback when the runtime dependency is absent.
//
// Identity constants live in open-sse/providers/antigravityAcp.js. The Hub
// desktop identity in src/mitm/antigravityIdeVersion.js is intentionally NOT
// used here: MITM keeps emulating the Hub for intercepted desktop traffic.

import { createHash } from "node:crypto";
import {
  ANTIGRAVITY_ACP_TLS_EMULATION,
  ANTIGRAVITY_ACP_USER_AGENT,
  acpUnaryHeaders,
  acpStreamHeaders,
  acpOAuthHeaders,
  acpUrllibGetHeaders,
} from "./antigravityAcp.js";
import { loadRuntimeDep } from "../services/lazyRuntime.js";
import { dbg } from "../utils/debugLog.js";

const DEFAULT_TIMEOUT_MS = 300000;
const TRANSPORT_CACHE_MAX = 8;

// Direct transports are pinned to a hostname+IP pair (MITM DNS bypass), so the
// cache key has three dimensions. "" is the unpinned direct transport.
const transports = new Map();

// wreq's HTTP/1 writer may reject hop-by-hop headers. If it does, the request is
// retried once without Connection and the transport keeps closing sockets
// (ephemeral), which is the observable equivalent of the ACP client.
let sendConnectionHeader = true;

export const ANTIGRAVITY_USER_AGENT = ANTIGRAVITY_ACP_USER_AGENT;
export { ANTIGRAVITY_ACP_TLS_EMULATION as ANTIGRAVITY_TLS_EMULATION };

function proxyLabel(proxyUrl) {
  if (!proxyUrl) return "";
  try {
    const parsed = new URL(String(proxyUrl));
    return parsed.protocol + "//" + parsed.hostname + (parsed.port ? ":" + parsed.port : "");
  } catch {
    return "unparseable-proxy-url";
  }
}

function bearerFromHeaders(headers) {
  if (!headers) return "";
  const read = (name, value) => {
    if (String(name).toLowerCase() !== "authorization") return "";
    const match = /^Bearer\s+(\S+)$/i.exec(String(value).trim());
    return match ? match[1] : "";
  };
  if (typeof headers.get === "function" && typeof headers.forEach === "function") {
    let token = "";
    headers.forEach((value, name) => { token = token || read(name, value); });
    return token;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair)) {
        const token = read(pair[0], pair[1]);
        if (token) return token;
      }
    }
    return "";
  }
  for (const name of Object.keys(headers)) {
    const token = read(name, headers[name]);
    if (token) return token;
  }
  return "";
}

function headersToObject(entries) {
  const headers = {};
  for (const [name, value] of entries) headers[name] = value;
  return headers;
}

function withoutConnectionHeader(entries) {
  return entries.filter(([name]) => String(name).toLowerCase() !== "connection");
}

function isConnectionHeaderRejection(error) {
  const message = String(error && error.message ? error.message : error).toLowerCase();
  return message.includes("connection") || message.includes("hop-by-hop") || message.includes("header");
}

async function loadWreq() {
  try {
    return await loadRuntimeDep("wreq-js");
  } catch {
    return null;
  }
}

function buildTransport(wreq, { proxyUrl, hostname, ip }) {
  const options = { emulation: ANTIGRAVITY_ACP_TLS_EMULATION };
  if (proxyUrl) options.proxy = proxyUrl;
  // Pin the address already resolved through the MITM-bypass resolver: the
  // system resolver may point this hostname at 9router's own MITM listener.
  if (!proxyUrl && hostname && ip) options.resolve = { [hostname]: ip };
  return wreq.createTransport(options);
}

async function getTransport(wreq, params) {
  const key = params.proxyUrl
    ? createHash("sha256").update(params.proxyUrl).digest("hex")
    : [params.hostname, params.ip].join("|");
  if (!transports.has(key)) {
    if (transports.size >= TRANSPORT_CACHE_MAX) {
      const oldestKey = transports.keys().next().value;
      const oldest = transports.get(oldestKey);
      transports.delete(oldestKey);
      oldest?.then?.((transport) => transport.close?.()).catch(() => {});
    }
    const pending = Promise.resolve()
      .then(() => buildTransport(wreq, params))
      .catch((error) => {
        transports.delete(key);
        throw error;
      });
    transports.set(key, pending);
  }
  return transports.get(key);
}

export function resetAntigravityTransports() {
  const pending = [...transports.values()];
  transports.clear();
  for (const promise of pending) promise?.then?.((transport) => transport.close?.()).catch(() => {});
}

function toResponse(res, proxyUrl) {
  const headers = new Headers();
  if (res?.headers?.forEach) {
    res.headers.forEach((value, name) => headers.set(String(name).toLowerCase(), value));
  }
  // Response-side proof that the tunnel carried the request. Never a request
  // header: Google must not see anything the client does not send.
  const label = proxyLabel(proxyUrl);
  if (label) headers.set("x-9r-proxy-via", label);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function fallbackFetch(url, options, proxyUrl) {
  if (proxyUrl) {
    throw new Error("The Antigravity transport requires its native runtime for proxy requests.");
  }
  const { fetch } = await import("undici");
  dbg("ANTIGRAVITY", "wreq-js unavailable: falling back to undici (header order/TLS profile degraded)");
  return fetch(url, options);
}

async function sendWithWreq({ wreq, url, target, headers, body, method, signal, timeoutMs, proxyUrl, resolvedIp, ephemeral }) {
  const transport = await getTransport(wreq, {
    proxyUrl: proxyUrl || "",
    hostname: target.hostname,
    ip: resolvedIp || "",
  });
  const request = {
    method: method || "POST",
    headers: sendConnectionHeader ? headers : withoutConnectionHeader(headers),
    ...(body === null || body === undefined ? {} : { body }),
    transport,
    ...(signal ? { signal } : {}),
    timeout: timeoutMs || DEFAULT_TIMEOUT_MS,
    // Decompress defensively if the server ignores Accept-Encoding: identity.
    compress: true,
    disableDefaultHeaders: true,
    redirect: "manual",
    // ACP's Python client opens a fresh connection per Cloud Code call.
    ...(ephemeral ? { ephemeral: true } : {}),
  };
  try {
    return await wreq.fetch(url, request);
  } catch (error) {
    if (sendConnectionHeader && isConnectionHeaderRejection(error)) {
      sendConnectionHeader = false;
      dbg("ANTIGRAVITY", "wreq rejected the Connection header; sending without it (connections still close per request)");
      return wreq.fetch(url, { ...request, headers: withoutConnectionHeader(headers) });
    }
    throw error;
  }
}

/**
 * Direct transport for every Cloud Code call. Signature matches the
 * proxyAwareFetch directFetch contract:
 *   (url, options, proxyUrl) -> Promise<Response>
 *
 * options.resolvedIp pins the address resolved through the MITM-bypass resolver;
 * only body, headers.Authorization, method, signal and timeoutMs are read. The
 * header set is rebuilt from the ACP profile, so nothing a caller adds (Accept,
 * provider overrides, x-request-source) can leak onto the wire.
 */
export async function antigravityDirectFetch(url, options = {}, proxyUrl = "") {
  const target = new URL(typeof url === "string" ? url : url.toString());
  const body = options.body === undefined || options.body === null
    ? null
    : typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  const accessToken = bearerFromHeaders(options.headers);
  const isStream = target.pathname.includes(":streamGenerateContent");
  const headers = isStream
    ? acpStreamHeaders({ host: target.host, accessToken, body, userAgent: options.userAgent })
    : acpUnaryHeaders({ host: target.host, accessToken, body, userAgent: options.userAgent });

  const wreq = await loadWreq();
  if (!wreq) {
    return fallbackFetch(url, {
      method: options.method || "POST",
      headers: headersToObject(sendConnectionHeader ? headers : withoutConnectionHeader(headers)),
      body: body === null ? undefined : body,
      signal: options.signal,
    }, proxyUrl);
  }

  const res = await sendWithWreq({
    wreq,
    url,
    target,
    headers,
    body,
    method: options.method || "POST",
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    proxyUrl,
    resolvedIp: options.resolvedIp,
    ephemeral: true,
  });
  return toResponse(res, proxyUrl);
}

// proxyAwareFetch only takes the proxy branch for adapters that declare it.
antigravityDirectFetch.proxyCapable = true;

/**
 * Token-endpoint transport (authorization_code exchange and refresh_token) with
 * the google-auth/requests wire shape. Keep-alive is intentional here: requests
 * pools token connections while the Cloud Code client closes its own.
 */
export async function antigravityOAuthDirectFetch(url, options = {}, proxyUrl = "") {
  const target = new URL(typeof url === "string" ? url : url.toString());
  const formBody = options.body === undefined || options.body === null
    ? ""
    : typeof options.body === "string" ? options.body : String(options.body);
  const headers = acpOAuthHeaders({ host: target.host, formBody });

  const wreq = await loadWreq();
  if (!wreq) {
    return fallbackFetch(url, {
      method: options.method || "POST",
      headers: headersToObject(sendConnectionHeader ? headers : withoutConnectionHeader(headers)),
      body: formBody,
      signal: options.signal,
    }, proxyUrl);
  }

  const res = await sendWithWreq({
    wreq,
    url,
    target,
    headers,
    body: formBody,
    method: options.method || "POST",
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    proxyUrl,
    resolvedIp: options.resolvedIp,
    ephemeral: false,
  });
  return toResponse(res, proxyUrl);
}

antigravityOAuthDirectFetch.proxyCapable = true;

/** OpenID userinfo with the urllib GET shape the ACP agent uses. */
export async function antigravityAcpUserInfo(accessToken, options = {}) {
  const { proxyAwareFetch } = await import("../utils/proxyFetch.js");
  const url = "https://www.googleapis.com/oauth2/v3/userinfo";
  const target = new URL(url);
  const directFetch = async (fetchUrl, init = {}, proxyUrl = "") => {
    const headers = acpUrllibGetHeaders({ host: target.host, accessToken });
    const wreq = await loadWreq();
    if (!wreq) {
      return fallbackFetch(fetchUrl, {
        method: "GET",
        headers: headersToObject(sendConnectionHeader ? headers : withoutConnectionHeader(headers)),
        signal: init.signal,
      }, proxyUrl);
    }
    const res = await sendWithWreq({
      wreq,
      url: fetchUrl,
      target,
      headers,
      body: null,
      method: "GET",
      signal: init.signal,
      timeoutMs: options.timeoutMs,
      proxyUrl,
      resolvedIp: init.resolvedIp,
      ephemeral: true,
    });
    return toResponse(res, proxyUrl);
  };
  directFetch.proxyCapable = true;
  return proxyAwareFetch(url, {
    method: "GET",
    headers: { Authorization: "Bearer " + accessToken },
    directFetch,
  }, options.proxyOptions || null);
}

/**
 * Ordered form POST used by the OAuth code exchange and refresh.
 * Returns the parsed JSON body (or null) and the status.
 */
export async function antigravityOAuthRequest(url, formBody, options = {}) {
  const { proxyAwareFetch } = await import("../utils/proxyFetch.js");
  const response = await proxyAwareFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: formBody,
    signal: options.signal || AbortSignal.timeout(options.timeoutMs || 10000),
    directFetch: antigravityOAuthDirectFetch,
  }, options.proxyOptions || null);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { response, json, text };
}

/**
 * JSON call helper for the metadata endpoints (loadCodeAssist, onboardUser,
 * fetchAvailableModels).
 *
 * @param {string} url
 * @param {{ accessToken: string, body?: string|null, method?: string, signal?: AbortSignal,
 *           timeoutMs?: number, proxyOptions?: object|null }} params
 * @returns {Promise<{ status: number, ok: boolean, headers: Headers, text: string, json: () => any }>}
 */
export async function antigravityMetadataRequest(url, params) {
  const { proxyAwareFetch } = await import("../utils/proxyFetch.js");
  const response = await proxyAwareFetch(url, {
    method: params.method || "POST",
    headers: { Authorization: "Bearer " + params.accessToken },
    ...(params.body === null || params.body === undefined ? {} : { body: params.body }),
    ...(params.signal ? { signal: params.signal } : {}),
    directFetch: antigravityDirectFetch,
  }, params.proxyOptions || null);
  const text = await response.text();
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    text,
    json: () => JSON.parse(text),
  };
}
