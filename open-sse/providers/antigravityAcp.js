// Identity and wire contract for Google's Zed Antigravity ACP agent.
//
// The provider emulates the agent the Antigravity Zed extension installs
// (agy_acp_server 1.5.2, hosted by Zed), not the desktop Hub app. Everything
// here was captured from the real agent (see docs/antigravity-client-fingerprint.md):
//
//   UA:   antigravity/acp/1.5.2 (aidev_client; os_type=linux; arch=amd64;
//         host_path=zed/1.30.2; proxy_client=antigravity/sdk)
//   wire: Python urllib -- Accept-Encoding: identity, Content-Length, Host,
//         Authorization, then user headers, Connection: close on HTTP/1.1
//   body: Python json.dumps formatting (comma-space, colon-space, ensure_ascii)
//   TLS:  Google CPython BoringSSL defaults (17-suite cipher list,
//         X25519MLKEM768/X25519/P-256/P-384, ALPN http/1.1, no GREASE)
//
// The Hub desktop identity stays in src/mitm/antigravityIdeVersion.js because
// MITM interception of the real desktop app keeps rewriting as the Hub; this
// module owns only the ACP surface. It must stay dependency-light: the whole
// file is imported by the routing engine and by the OAuth call path.

import { antigravityGoOs, antigravityGoArch } from "../../src/mitm/antigravityIdeVersion.js";

export const ANTIGRAVITY_ACP_AGENT_VERSION = "1.5.2";
export const ANTIGRAVITY_ACP_HOST_SURFACE = "zed";
// The Zed release the agent was initialised from (ACP clientInfo.version).
export const ANTIGRAVITY_ACP_HOST_VERSION = "1.30.2";
export const ANTIGRAVITY_ACP_CLIENT_TOKEN = "antigravity";
export const ANTIGRAVITY_ACP_PROXY_CLIENT = "antigravity/sdk";

export const ANTIGRAVITY_ACP_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/aicode",
];

// google-auth signs its token calls as the Python runtime it runs on.
export const ANTIGRAVITY_ACP_OAUTH_USER_AGENT = "python-requests/2.34.2";
export const ANTIGRAVITY_ACP_OAUTH_CLIENT_HEADER = "gl-python/3.14.8 auth/2.62.1 cred-type/u";

export function buildAntigravityAcpUserAgent(options) {
  const opts = options || {};
  const osType = opts.osType || antigravityGoOs();
  const arch = opts.arch || antigravityGoArch();
  const hostSurface = opts.hostSurface || ANTIGRAVITY_ACP_HOST_SURFACE;
  const hostVersion = opts.hostVersion || ANTIGRAVITY_ACP_HOST_VERSION;
  const agentVersion = opts.agentVersion || ANTIGRAVITY_ACP_AGENT_VERSION;
  return "antigravity/acp/" + agentVersion
    + " (aidev_client; os_type=" + osType
    + "; arch=" + arch
    + "; host_path=" + hostSurface + "/" + hostVersion
    + "; proxy_client=" + ANTIGRAVITY_ACP_PROXY_CLIENT + ")";
}

export const ANTIGRAVITY_ACP_USER_AGENT = buildAntigravityAcpUserAgent();

// --- Python json.dumps compatible serializer --------------------------------

function hex4(code) {
  return ("000" + code.toString(16)).slice(-4);
}

function pythonString(value) {
  // JSON.stringify already escapes quotes, backslashes and control characters
  // the way Python does; ensure_ascii additionally escapes every non-ASCII
  // code unit (astral characters become a UTF-16 surrogate pair, as Python).
  return JSON.stringify(value).replace(/[\u0080-\uffff]/g, function (char) {
    return "\\u" + hex4(char.charCodeAt(0));
  });
}

function pythonNumber(value) {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  // Python prints 1.0 for floats and 1 for ints; JS collapses both to 1. The
  // only divergence left is a float that happens to have an integer value.
  return String(value);
}

export function stringifyPythonJson(value) {
  if (value === null || value === undefined) return "null";
  const type = typeof value;
  if (type === "string") return pythonString(value);
  if (type === "number") return pythonNumber(value);
  if (type === "boolean") return value ? "true" : "false";
  if (type === "bigint") return String(value);
  if (Array.isArray(value)) {
    const items = value.map(function (item) {
      return item === undefined ? "null" : stringifyPythonJson(item);
    });
    return "[" + items.join(", ") + "]";
  }
  if (type === "object") {
    const keys = Object.keys(value);
    const parts = [];
    for (const key of keys) {
      const item = value[key];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
      parts.push(pythonString(key) + ": " + stringifyPythonJson(item));
    }
    return "{" + parts.join(", ") + "}";
  }
  return "null";
}

// --- Bodies -----------------------------------------------------------------

export const ANTIGRAVITY_ACP_METADATA = { ideType: "ANTIGRAVITY" };
export const ANTIGRAVITY_ACP_LOAD_CODE_ASSIST_BODY = '{"metadata": {"ideType": "ANTIGRAVITY"}}';
export const ANTIGRAVITY_ACP_EMPTY_BODY = "{}";

export function acpOnboardUserBody(tierId) {
  const tier = typeof tierId === "string" && tierId.trim() ? tierId.trim() : "free-tier";
  return '{"tierId": "' + tier + '", "metadata": {"ideType": "ANTIGRAVITY"}}';
}

// The ACP agent forwards the raw cloudaicompanionProject value; the backend
// returns an object with an id, and the agent serialises it verbatim.
export function acpProject(projectId) {
  if (projectId === null || projectId === undefined) return null;
  if (typeof projectId === "object") {
    const id = projectId.id;
    return typeof id === "string" && id.trim() ? { id: id.trim() } : null;
  }
  if (typeof projectId !== "string") return null;
  const trimmed = projectId.trim();
  return trimmed ? { id: trimmed } : null;
}

export function acpAvailableModelsBody(projectId) {
  const project = acpProject(projectId);
  // The real client would send {"project": ""} when no project is resolved; the
  // router keeps the empty-anonymous body instead so a cold catalog still works.
  if (!project) return ANTIGRAVITY_ACP_EMPTY_BODY;
  return stringifyPythonJson({ project: project });
}

// --- Header tuples ----------------------------------------------------------

function contentLength(body) {
  return String(Buffer.byteLength(String(body)));
}

// Python urllib writes its own headers first (Accept-Encoding, Content-Length,
// Host), then the caller's dict in insertion order, then Connection: close.
// ccpa_client._request_json inserts Authorization, User-Agent, Content-Type;
// stream_generate_content inserts Authorization, Content-Type, User-Agent.
export function acpUnaryHeaders(opts) {
  const o = opts || {};
  return [
    ["Accept-Encoding", "identity"],
    ["Content-Length", contentLength(o.body)],
    ["Host", o.host],
    ["Authorization", "Bearer " + o.accessToken],
    ["User-Agent", o.userAgent || ANTIGRAVITY_ACP_USER_AGENT],
    ["Content-Type", "application/json"],
    ["Connection", "close"],
  ];
}

export function acpStreamHeaders(opts) {
  const o = opts || {};
  return [
    ["Accept-Encoding", "identity"],
    ["Content-Length", contentLength(o.body)],
    ["Host", o.host],
    ["Authorization", "Bearer " + o.accessToken],
    ["Content-Type", "application/json"],
    ["User-Agent", o.userAgent || ANTIGRAVITY_ACP_USER_AGENT],
    ["Connection", "close"],
  ];
}

// requests/urllib3 shape for the token endpoint (google-auth transport).
export function acpOAuthHeaders(opts) {
  const o = opts || {};
  return [
    ["Host", o.host],
    ["User-Agent", ANTIGRAVITY_ACP_OAUTH_USER_AGENT],
    ["Accept-Encoding", "gzip, deflate, br"],
    ["Accept", "*/*"],
    ["Connection", "keep-alive"],
    ["Content-Type", "application/x-www-form-urlencoded"],
    ["x-goog-api-client", ANTIGRAVITY_ACP_OAUTH_CLIENT_HEADER],
    ["Content-Length", contentLength(o.formBody)],
  ];
}

// urllib GET for the OpenID userinfo endpoint.
export function acpUrllibGetHeaders(opts) {
  const o = opts || {};
  return [
    ["Host", o.host],
    ["Accept-Encoding", "identity"],
    ["Authorization", "Bearer " + o.accessToken],
    ["Connection", "close"],
  ];
}

// --- OAuth forms ------------------------------------------------------------

export const ANTIGRAVITY_ACP_REFRESH_FORM_ORDER = ["grant_type", "client_id", "client_secret", "refresh_token", "scope"];
export const ANTIGRAVITY_ACP_EXCHANGE_FORM_ORDER = ["grant_type", "client_id", "client_secret", "code", "code_verifier", "redirect_uri"];

export function acpRefreshForm(opts) {
  const o = opts || {};
  const scopes = Array.isArray(o.scopes) && o.scopes.length ? o.scopes : ANTIGRAVITY_ACP_SCOPES;
  const params = new URLSearchParams();
  params.set("grant_type", "refresh_token");
  params.set("client_id", o.clientId || "");
  params.set("client_secret", o.clientSecret || "");
  params.set("refresh_token", o.refreshToken || "");
  params.set("scope", scopes.join(" "));
  return params.toString();
}

export function acpExchangeForm(opts) {
  const o = opts || {};
  const params = new URLSearchParams();
  params.set("grant_type", "authorization_code");
  params.set("client_id", o.clientId || "");
  params.set("client_secret", o.clientSecret || "");
  params.set("code", o.code || "");
  if (o.codeVerifier) params.set("code_verifier", o.codeVerifier);
  params.set("redirect_uri", o.redirectUri || "");
  return params.toString();
}

// --- TLS --------------------------------------------------------------------

// Captured ClientHello from Google CPython 3.14 (BoringSSL):
//   suites  TLS1.3 first, then the legacy list incl. static RSA suites
//   curves  X25519MLKEM768, X25519, P-256, P-384
//   sigalgs 0403 0804 0401 0503 0805 0501 0806 0601 0201
//   extensions 0,23,65281,10,11,35,16,13,51,45,43 (ALPN http/1.1, no GREASE)
export const ANTIGRAVITY_ACP_TLS_EMULATION = {
  tlsOptions: {
    alpnProtocols: ["HTTP1"],
    alpsProtocols: [],
    alpsUseNewCodepoint: false,
    minTlsVersion: "1.2",
    maxTlsVersion: "1.3",
    greaseEnabled: false,
    permuteExtensions: false,
    sessionTicket: true,
    pskDheKe: true,
    enableSignedCertTimestamps: false,
    enableOcspStapling: false,
    enableEchGrease: false,
    preserveTls13CipherList: false,
    cipherList: [
      "TLS_AES_128_GCM_SHA256",
      "TLS_AES_256_GCM_SHA384",
      "TLS_CHACHA20_POLY1305_SHA256",
      "ECDHE-ECDSA-AES128-GCM-SHA256",
      "ECDHE-RSA-AES128-GCM-SHA256",
      "ECDHE-ECDSA-AES256-GCM-SHA384",
      "ECDHE-RSA-AES256-GCM-SHA384",
      "ECDHE-ECDSA-CHACHA20-POLY1305",
      "ECDHE-RSA-CHACHA20-POLY1305",
      "ECDHE-ECDSA-AES128-SHA",
      "ECDHE-RSA-AES128-SHA",
      "ECDHE-ECDSA-AES256-SHA",
      "ECDHE-RSA-AES256-SHA",
      "AES128-GCM-SHA256",
      "AES256-GCM-SHA384",
      "AES128-SHA",
      "AES256-SHA",
    ].join(":"),
    curvesList: "X25519MLKEM768:X25519:P-256:P-384",
    sigalgsList: [
      "ecdsa_secp256r1_sha256",
      "rsa_pss_rsae_sha256",
      "rsa_pkcs1_sha256",
      "ecdsa_secp384r1_sha384",
      "rsa_pss_rsae_sha384",
      "rsa_pkcs1_sha384",
      "rsa_pss_rsae_sha512",
      "rsa_pkcs1_sha512",
      "rsa_pkcs1_sha1",
    ].join(":"),
  },
};
