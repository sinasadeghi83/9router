// The provider must present exactly what the Zed Antigravity ACP agent sends:
// one UA shape, one accessor per call kind, Python-format bodies and the
// CPython/BoringSSL TLS profile. Every expectation below is a capture from the
// real agent (tests/fixtures/antigravity-acp/captured.json).
import { createRequire } from "module";
import { describe, expect, it } from "vitest";
import { createServer } from "http";
import { readFileSync } from "fs";
import {
  ANTIGRAVITY_ACP_USER_AGENT,
  ANTIGRAVITY_ACP_AGENT_VERSION,
  ANTIGRAVITY_ACP_HOST_VERSION,
  ANTIGRAVITY_ACP_LOAD_CODE_ASSIST_BODY,
  ANTIGRAVITY_ACP_EMPTY_BODY,
  ANTIGRAVITY_ACP_SCOPES,
  ANTIGRAVITY_ACP_TLS_EMULATION,
  ANTIGRAVITY_ACP_REFRESH_FORM_ORDER,
  acpUnaryHeaders,
  acpStreamHeaders,
  acpOAuthHeaders,
  acpUrllibGetHeaders,
  acpOnboardUserBody,
  acpAvailableModelsBody,
  acpRefreshForm,
  stringifyPythonJson,
} from "../../open-sse/providers/antigravityAcp.js";
import { antigravityDirectFetch } from "../../open-sse/providers/antigravityClient.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import antigravity from "../../open-sse/providers/registry/antigravity.js";
import { ANTIGRAVITY_IDE_USER_AGENT } from "../../open-sse/providers/shared.js";

const require = createRequire(import.meta.url);
const mitm = require("../../src/mitm/antigravityIdeVersion.js");
const captured = JSON.parse(readFileSync(new URL("../fixtures/antigravity-acp/captured.json", import.meta.url), "utf8"));

const GOOS = { darwin: "darwin", linux: "linux", win32: "windows" }[process.platform] || process.platform;
const GOARCH = { x64: "amd64", arm64: "arm64", ia32: "386", arm: "arm" }[process.arch] || process.arch;

describe("Antigravity ACP identity", () => {
  it("emits the structured ACP UA with the Zed host_path", () => {
    expect(ANTIGRAVITY_ACP_AGENT_VERSION).toBe("1.5.2");
    expect(ANTIGRAVITY_ACP_HOST_VERSION).toBe("1.30.2");
    expect(ANTIGRAVITY_ACP_USER_AGENT).toBe(
      "antigravity/acp/1.5.2 (aidev_client; os_type=" + GOOS + "; arch=" + GOARCH +
      "; host_path=zed/1.30.2; proxy_client=antigravity/sdk)"
    );
    expect(ANTIGRAVITY_ACP_USER_AGENT).toBe(captured.userAgent.replace("linux", GOOS).replace("amd64", GOARCH));
  });

  it("keeps the Hub UA available for MITM only", () => {
    // The provider UA is ACP; the MITM module still rewrites intercepted Hub
    // traffic with the Hub shape, so the two surfaces cannot be confused.
    expect(ANTIGRAVITY_IDE_USER_AGENT).toBe(ANTIGRAVITY_ACP_USER_AGENT);
    expect(mitm.buildAntigravityUserAgent("9.9.9"))
      .toBe("antigravity/hub/9.9.9 (aidev_client; os_type=" + GOOS + "; arch=" + GOARCH + "; cl=1029311855)");
  });

  it("writes the captured unary header block", () => {
    const headers = acpUnaryHeaders({ host: "daily-cloudcode-pa.googleapis.com", accessToken: "tok", body: "{}" });
    expect(headers.map(([name]) => name)).toEqual(captured.loadCodeAssist.headerOrder);
    expect(headers).toEqual([
      ["Accept-Encoding", "identity"],
      ["Content-Length", "2"],
      ["Host", "daily-cloudcode-pa.googleapis.com"],
      ["Authorization", "Bearer tok"],
      ["User-Agent", ANTIGRAVITY_ACP_USER_AGENT],
      ["Content-Type", "application/json"],
      ["Connection", "close"],
    ]);
  });

  it("writes the captured stream header block (UA after Content-Type)", () => {
    const headers = acpStreamHeaders({ host: "daily-cloudcode-pa.googleapis.com", accessToken: "tok", body: "{}" });
    expect(headers.map(([name]) => name)).toEqual(captured.streamGenerateContent.headerOrder);
    expect(headers.map(([name]) => name)).not.toContain("Accept");
  });

  it("writes the captured OAuth header block", () => {
    const headers = acpOAuthHeaders({ host: "oauth2.googleapis.com", formBody: "a=b" });
    expect(headers.map(([name]) => name)).toEqual(captured.refresh.headerOrder);
    expect(headers.find(([name]) => name === "User-Agent")[1]).toBe(captured.refresh.userAgent);
    expect(headers.find(([name]) => name === "x-goog-api-client")[1]).toBe(captured.refresh.clientHeader);
  });

  it("writes the urllib userinfo GET header block", () => {
    const headers = acpUrllibGetHeaders({ host: "www.googleapis.com", accessToken: "tok" });
    expect(headers.map(([name]) => name)).toEqual(["Host", "Accept-Encoding", "Authorization", "Connection"]);
  });

  it("carries the captured bodies byte for byte", () => {
    expect(ANTIGRAVITY_ACP_LOAD_CODE_ASSIST_BODY).toBe(captured.loadCodeAssist.body);
    expect(Buffer.byteLength(ANTIGRAVITY_ACP_LOAD_CODE_ASSIST_BODY)).toBe(captured.loadCodeAssist.contentLength);
    expect(acpOnboardUserBody("free-tier")).toBe('{"tierId": "free-tier", "metadata": {"ideType": "ANTIGRAVITY"}}');
  });

  it("sends a scalar project ID for model discovery when available", () => {
    expect(acpAvailableModelsBody("p1")).toBe('{"project": "p1"}');
    expect(acpAvailableModelsBody({ id: " p1 " })).toBe('{"project": "p1"}');
    expect(acpAvailableModelsBody(null)).toBe(ANTIGRAVITY_ACP_EMPTY_BODY);
  });

  it("serializes like Python json.dumps", () => {
    expect(stringifyPythonJson({ a: 1, b: [1, "x"], c: null, d: true })).toBe('{"a": 1, "b": [1, "x"], "c": null, "d": true}');
    expect(stringifyPythonJson({ text: "caf\\u00e9" })).toBe('{"text": "caf\\\\u00e9"}');
    expect(stringifyPythonJson([undefined, 2])).toBe("[null, 2]");
  });

  it("declares the captured TLS profile", () => {
    const tls = ANTIGRAVITY_ACP_TLS_EMULATION.tlsOptions;
    expect(tls.alpnProtocols).toEqual(["HTTP1"]);
    expect(tls.greaseEnabled).toBe(false);
    expect(tls.sessionTicket).toBe(true);
    expect(tls.pskDheKe).toBe(true);
    expect(tls.enableSignedCertTimestamps).toBe(false);
    expect(tls.enableOcspStapling).toBe(false);
    expect(tls.curvesList).toBe("X25519MLKEM768:X25519:P-256:P-384");
    expect(tls.cipherList.split(":")).toHaveLength(captured.clientHello.ciphers.length);
    expect(tls.cipherList.split(":")[0]).toBe("TLS_AES_128_GCM_SHA256");
    expect(tls.cipherList.split(":")[16]).toBe("AES256-SHA");
    expect(tls.sigalgsList.split(":")).toHaveLength(captured.clientHello.sigalgs.length);
    expect(tls).not.toHaveProperty("extensionPermutation");
  });

  it("keeps the OAuth forms in the captured order", () => {
    expect(ANTIGRAVITY_ACP_REFRESH_FORM_ORDER).toEqual(captured.refresh.formOrder);
    const form = new URLSearchParams(acpRefreshForm({ clientId: "c", clientSecret: "s", refreshToken: "r" }));
    expect(form.has("scope")).toBe(false);
    const explicit = new URLSearchParams(acpRefreshForm({
      clientId: "c", clientSecret: "s", refreshToken: "r", scopes: ["existing-scope"],
    }));
    expect([...explicit.keys()]).toEqual(captured.refresh.formOrder);
    expect(explicit.get("scope")).toBe("existing-scope");
  });

  it("authorize URL requests exactly the ACP scopes with PKCE", async () => {
    const { default: provider } = await import("../../src/lib/oauth/providers/antigravity.js");
    const url = new URL(provider.buildAuthUrl(provider.config, "http://127.0.0.1:1234/callback", "state", "challenge"));
    expect(url.searchParams.get("scope")).toBe(ANTIGRAVITY_ACP_SCOPES.join(" "));
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe("challenge");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
  });

  it("registry advertises the ACP UA and the three scopes", () => {
    expect(antigravity.transport.headers["User-Agent"]).toBe(ANTIGRAVITY_ACP_USER_AGENT);
    expect(antigravity.oauth.loadCodeAssistUserAgent).toBe(ANTIGRAVITY_ACP_USER_AGENT);
    expect(antigravity.oauth.scopes).toEqual(ANTIGRAVITY_ACP_SCOPES);
    expect(antigravity.oauth.userInfoUrl).toBe("https://www.googleapis.com/oauth2/v3/userinfo");
  });

  it("builds the ACP envelope: project/model/request only", () => {
    const executor = new AntigravityExecutor();
    const out = executor.transformRequest("gemini-2.5-flash", {
      request: { contents: [{ role: "user", parts: [{ text: "hi" }] }], sessionId: "123" },
    }, true, { projectId: "project-1", connectionId: "conn-1" });
    // Key insertion order matches the captured body: project, model, request.
    expect(Object.keys(out)).toEqual(captured.streamGenerateContent.topLevelKeys);
    expect(out.project).toBe("project-1");
    expect(out).not.toHaveProperty("requestId");
    expect(out).not.toHaveProperty("userAgent");
    expect(out).not.toHaveProperty("requestType");
    const serialized = executor.serializeBody(out);
    expect(serialized.startsWith('{"project": "project-1", "model": ')).toBe(true);
  });

  it("declares the direct transport as proxy capable", () => {
    expect(typeof antigravityDirectFetch).toBe("function");
    expect(antigravityDirectFetch.proxyCapable).toBe(true);
  });

  it("puts exactly the captured wire block on the wire and closes each connection", async () => {
    const capturedReqs = [];
    let connections = 0;
    const server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = [];
        for (let i = 0; i < req.rawHeaders.length; i += 2) raw.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
        capturedReqs.push({ raw, body: Buffer.concat(chunks).toString(), httpVersion: req.httpVersion, url: req.url });
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    server.on("connection", () => { connections++; });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const body = ANTIGRAVITY_ACP_LOAD_CODE_ASSIST_BODY;
    try {
      const unary = await antigravityDirectFetch("http://127.0.0.1:" + port + "/v1internal:loadCodeAssist", {
        method: "POST", headers: { Authorization: "Bearer tok" }, body,
      });
      await unary.text();
      const stream = await antigravityDirectFetch("http://127.0.0.1:" + port + "/v1internal:streamGenerateContent?alt=sse", {
        method: "POST", headers: { Authorization: "Bearer tok" }, body,
      });
      await stream.text();
    } finally {
      server.close();
    }
    expect(capturedReqs).toHaveLength(2);
    expect(capturedReqs[0].httpVersion).toBe("1.1");
    expect(capturedReqs[0].raw.map(([name]) => name)).toEqual(captured.loadCodeAssist.headerOrder);
    expect(capturedReqs[0].raw).toEqual([
      ["Accept-Encoding", "identity"],
      ["Content-Length", String(Buffer.byteLength(body))],
      ["Host", "127.0.0.1:" + port],
      ["Authorization", "Bearer tok"],
      ["User-Agent", ANTIGRAVITY_ACP_USER_AGENT],
      ["Content-Type", "application/json"],
      ["Connection", "close"],
    ]);
    expect(capturedReqs[0].body).toBe(body);
    expect(capturedReqs[1].raw.map(([name]) => name)).toEqual(captured.streamGenerateContent.headerOrder);
    expect(connections).toBe(2);
  });
});
