"use strict";

// Single source of truth for the impersonated Antigravity (Hub desktop) client
// identity, plus the byte-exact wire shape its language server produces.
//
// Captured from the real client, Antigravity 2.35.2: the desktop app launches
// its bundled Go language server with
//   --override_ide_name antigravity --subclient_type hub
//   --override_ide_version <app version> --override_user_agent_name antigravity
// and the language server stamps every Cloud Code request with
//   antigravity/hub/2.35.2 (aidev_client; os_type=linux; arch=amd64; cl=1029311855)
// over HTTP/1.1 with exactly six headers, in this order:
//   Host, User-Agent, Content-Length, Authorization, Content-Type, Accept-Encoding: gzip
// (no Accept, no Connection, no client-metadata, no x-goog-* headers).
//
// This module is copied verbatim into the standalone/CLI MITM bundle, so it must
// stay import-free and dependency-free (process primitives only).
// open-sse/providers/shared.js imports FROM here; never the reverse.

const ANTIGRAVITY_IDE_VERSION = "2.35.2";

// Language-server build changelist: "language_server --stamp" prints
// "Built at CL: 1029311855" for the 2.35.2 desktop package. The client appends it
// to the User-Agent as cl=<n>; it is part of the identity, not a version.
const ANTIGRAVITY_BUILD_CL = "1029311855";

const ANTIGRAVITY_PRODUCT = "antigravity";
const ANTIGRAVITY_SUBCLIENT = "hub";
const ANTIGRAVITY_UA_HUB_PREFIX = "antigravity/hub/";
const ANTIGRAVITY_UA_BARE_PREFIX = "antigravity/";

// Go runtime.GOOS / GOARCH spellings are the only ones the backend User-Agent
// parser accepts. The official ACP agent maps the host the same way.
const GOOS_BY_PLATFORM = {
  darwin: "darwin",
  linux: "linux",
  win32: "windows",
  freebsd: "freebsd",
  openbsd: "openbsd",
  sunos: "solaris",
};

const GOARCH_BY_ARCH = {
  x64: "amd64",
  arm64: "arm64",
  ia32: "386",
  arm: "arm",
  ppc64: "ppc64",
  s390x: "s390x",
};

function antigravityGoOs(platformName) {
  const value = platformName === undefined ? process.platform : platformName;
  return GOOS_BY_PLATFORM[value] || String(value || "unknown");
}

function antigravityGoArch(archName) {
  const value = archName === undefined ? process.arch : archName;
  return GOARCH_BY_ARCH[value] || String(value || "unknown");
}

// Structured (aidev) User-Agent the Hub language server sends:
//   antigravity/<subclient>/<ideVersion> (aidev_client; os_type=..; arch=..; cl=..)
function buildAntigravityUserAgent(version, options) {
  const opts = options || {};
  const osType = opts.osType || antigravityGoOs();
  const arch = opts.arch || antigravityGoArch();
  const cl = opts.cl || ANTIGRAVITY_BUILD_CL;
  const subclient = opts.subclient === undefined ? ANTIGRAVITY_SUBCLIENT : opts.subclient;
  const prefix = subclient
    ? ANTIGRAVITY_UA_HUB_PREFIX.replace("hub/", subclient + "/")
    : ANTIGRAVITY_UA_BARE_PREFIX;
  return prefix + version + " (aidev_client; os_type=" + osType + "; arch=" + arch + "; cl=" + cl + ")";
}

// Registry metadata the client sends on loadCodeAssist / onboardUser. The real
// client sends the enum name, never the numeric value, and sends no
// platform/pluginType dimensions.
const ANTIGRAVITY_METADATA = { ideType: "ANTIGRAVITY" };

// Exact bodies captured from the language server, byte for byte (keep the space
// in onboardUser: it is what the client puts on the wire).
const ANTIGRAVITY_LOAD_CODE_ASSIST_BODY = JSON.stringify({ metadata: ANTIGRAVITY_METADATA });
const ANTIGRAVITY_LIST_EXPERIMENTS_BODY = JSON.stringify({ metadata: { updateChannel: "stable" } });
const ANTIGRAVITY_EMPTY_BODY = "{}";

function antigravityOnboardUserBody(tierId) {
  const tier = typeof tierId === "string" && tierId.trim() ? tierId.trim() : "free-tier";
  return '{"tierId":"' + tier + '", "metadata":{"ideType":"ANTIGRAVITY"}}';
}

// Header list, in wire order, of a Cloud Code request the desktop client makes.
// body may be null for GET requests, which carry no Content-Length/Content-Type.
const ANTIGRAVITY_HEADER_ORDER = [
  "Host",
  "User-Agent",
  "Content-Length",
  "Authorization",
  "Content-Type",
  "Accept-Encoding",
];

function buildAntigravityWireHeaders(opts) {
  const o = opts || {};
  const hasBody = o.body !== null && o.body !== undefined;
  const headers = [
    ["Host", o.host || ""],
    ["User-Agent", o.userAgent || buildAntigravityUserAgent(ANTIGRAVITY_IDE_VERSION)],
  ];
  if (hasBody) headers.push(["Content-Length", String(Buffer.byteLength(String(o.body)))]);
  if (o.accessToken) headers.push(["Authorization", "Bearer " + o.accessToken]);
  if (hasBody) headers.push(["Content-Type", "application/json"]);
  headers.push(["Accept-Encoding", "gzip"]);
  return headers;
}

// TLS profile: the language server uses a Google-internal Go TLS stack, not
// stock crypto/tls and not OpenSSL. Captured ClientHello (2026-11-27):
//   record version 0x0301, legacy_version 0x0303, TLS1.3 suites last,
//   extension order [11, 65281, 23, 18, 5, 10, 13, 50, 16, 43, 51],
//   groups [X25519MLKEM768, SecP256r1MLKEM768, SecP384r1MLKEM1024, X25519,
//   P-256, P-384, P-521], ALPN http/1.1 only, no GREASE, no session ticket.
// BoringSSL can carry every knob except the two P-curve ML-KEM groups and the
// PSS-PSS signature schemes; see docs/antigravity-client-fingerprint.md.
const ANTIGRAVITY_TLS_EMULATION = {
  tlsOptions: {
    alpnProtocols: ["HTTP1"],
    alpsProtocols: [],
    alpsUseNewCodepoint: false,
    minTlsVersion: "1.2",
    maxTlsVersion: "1.3",
    greaseEnabled: false,
    permuteExtensions: false,
    sessionTicket: false,
    preSharedKey: false,
    pskSkipSessionTicket: true,
    // Drops psk_key_exchange_modes (45): the captured ClientHello has none,
    // because the client never offers TLS 1.3 session resumption.
    pskDheKe: false,
    enableSignedCertTimestamps: true,
    enableOcspStapling: true,
    enableEchGrease: false,
    preserveTls13CipherList: true,
    cipherList: [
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
      "TLS_AES_128_GCM_SHA256",
      "TLS_AES_256_GCM_SHA384",
      "TLS_CHACHA20_POLY1305_SHA256",
    ].join(":"),
    curvesList: "X25519MLKEM768:X25519:P-256:P-384:P-521",
    sigalgsList: [
      "rsa_pss_rsae_sha256",
      "ecdsa_secp256r1_sha256",
      "ed25519",
      "rsa_pss_rsae_sha384",
      "rsa_pss_rsae_sha512",
      "rsa_pkcs1_sha256",
      "rsa_pkcs1_sha384",
      "rsa_pkcs1_sha512",
      "ecdsa_secp384r1_sha384",
      "ecdsa_secp521r1_sha512",
    ].join(":"),
    extensionPermutation: [11, 65281, 23, 18, 5, 10, 13, 50, 16, 43, 51],
  },
};

// --- MITM identity rewrite --------------------------------------------------

function isAntigravityUserAgent(userAgent) {
  return typeof userAgent === "string" &&
    (userAgent.indexOf(ANTIGRAVITY_UA_HUB_PREFIX) === 0 ||
      userAgent.indexOf(ANTIGRAVITY_UA_BARE_PREFIX) === 0);
}

// Legacy Hub shape ("antigravity/hub/<v> darwin/arm64") and legacy bare shape
// ("antigravity/<v>") predate the structured aidev form. Both are parsed so an
// intercepted older client is upgraded to a shape the backend actually sees.
function parseLegacySuffix(suffix) {
  const match = /^ ([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(suffix || "");
  if (!match) return {};
  return {
    platformName: match[1],
    archName: match[2],
    osType: antigravityGoOs(match[1]),
    arch: antigravityGoArch(match[2]),
  };
}

function parseAidevDimensions(inner) {
  const dims = {};
  const parts = String(inner || "").split(";");
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i].trim();
    if (!item) continue;
    const eq = item.indexOf("=");
    if (eq === -1) continue;
    dims[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
  }
  return dims;
}

// Canonical version and build, peer's real platform: when a legacy shape is
// upgraded, the OS/arch it advertised is kept. Platform is the peer's identity;
// the version and build are 9router's choice.
function rewriteAntigravityUserAgent(userAgent, version) {
  if (!isAntigravityUserAgent(userAgent)) return userAgent;

  const isHub = userAgent.indexOf(ANTIGRAVITY_UA_HUB_PREFIX) === 0;
  const prefix = isHub ? ANTIGRAVITY_UA_HUB_PREFIX : ANTIGRAVITY_UA_BARE_PREFIX;
  const rest = userAgent.slice(prefix.length);

  const structured = /^([^ (]+) \(([^)]*)\)$/.exec(rest);
  if (structured) {
    const dims = parseAidevDimensions(structured[2]);
    return buildAntigravityUserAgent(version, {
      subclient: isHub ? "hub" : "",
      osType: dims.os_type || antigravityGoOs(),
      arch: dims.arch || antigravityGoArch(),
    });
  }

  const legacy = /^([^ ]+)( .*)?$/.exec(rest);
  if (!legacy) return userAgent;
  const parsed = parseLegacySuffix(legacy[2] || "");
  return buildAntigravityUserAgent(version, {
    subclient: isHub ? "hub" : "",
    osType: parsed.osType || antigravityGoOs(),
    arch: parsed.arch || antigravityGoArch(),
  });
}

function shouldRewriteMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  if (String(metadata.ideName || "").toLowerCase() === "antigravity") return true;
  if (String(metadata.ideType || "").toUpperCase() === "ANTIGRAVITY") return true;
  return Object.prototype.hasOwnProperty.call(metadata, "ideVersion");
}

function parseJsonBody(bodyBuffer) {
  try {
    return JSON.parse(bodyBuffer.toString());
  } catch {
    return null;
  }
}

// Only generation requests are touched: catalog/quota traffic keeps the
// intercepting client's own identity on purpose. Non-JSON bodies stay opaque.
function applyAntigravityIdeVersionOverride(bodyBuffer, headers, requestUrl) {
  const isGenerationEndpoint = typeof requestUrl === "string" &&
    (requestUrl.indexOf(":generateContent") !== -1 ||
      requestUrl.indexOf(":streamGenerateContent") !== -1);
  if (!isGenerationEndpoint) {
    return { bodyBuffer: bodyBuffer, headers: headers, applied: false, version: ANTIGRAVITY_IDE_VERSION };
  }

  const nextHeaders = { ...headers };
  let applied = false;
  const names = Object.keys(nextHeaders);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (name.toLowerCase() !== "user-agent") continue;
    const rewritten = rewriteAntigravityUserAgent(nextHeaders[name], ANTIGRAVITY_IDE_VERSION);
    if (rewritten !== nextHeaders[name]) {
      nextHeaders[name] = rewritten;
      applied = true;
    }
  }

  const parsed = parseJsonBody(bodyBuffer);
  if (!shouldRewriteMetadata(parsed && parsed.metadata)) {
    return { bodyBuffer: bodyBuffer, headers: nextHeaders, applied: applied, version: ANTIGRAVITY_IDE_VERSION };
  }

  parsed.metadata.ideVersion = ANTIGRAVITY_IDE_VERSION;
  const nextBodyBuffer = Buffer.from(JSON.stringify(parsed));
  return { bodyBuffer: nextBodyBuffer, headers: nextHeaders, applied: true, version: ANTIGRAVITY_IDE_VERSION };
}

module.exports = {
  ANTIGRAVITY_IDE_VERSION,
  ANTIGRAVITY_BUILD_CL,
  ANTIGRAVITY_PRODUCT,
  ANTIGRAVITY_SUBCLIENT,
  ANTIGRAVITY_METADATA,
  ANTIGRAVITY_LOAD_CODE_ASSIST_BODY,
  ANTIGRAVITY_LIST_EXPERIMENTS_BODY,
  ANTIGRAVITY_EMPTY_BODY,
  ANTIGRAVITY_HEADER_ORDER,
  ANTIGRAVITY_TLS_EMULATION,
  antigravityGoOs,
  antigravityGoArch,
  antigravityOnboardUserBody,
  applyAntigravityIdeVersionOverride,
  buildAntigravityUserAgent,
  buildAntigravityWireHeaders,
  isAntigravityUserAgent,
  rewriteAntigravityUserAgent,
  shouldRewriteMetadata,
};



