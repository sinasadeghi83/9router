import http from "node:http";
import net from "node:net";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  direct: vi.fn(),
  ProxyAgent: vi.fn(),
  SocksProxyAgent: vi.fn(),
  request: vi.fn(),
  createTransport: vi.fn(),
  httpsRequest: vi.fn(),
}));

vi.mock("open-sse/services/lazyRuntime.js", () => ({ loadRuntimeDep: mocks.load }));
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fetch: (...args) => mocks.direct(...args),
    ProxyAgent: function MockProxyAgent(opts) {
      return mocks.ProxyAgent(opts);
    },
  };
});
vi.mock("socks-proxy-agent", () => ({
  SocksProxyAgent: function MockSocksProxyAgent(uri) {
    return mocks.SocksProxyAgent(uri);
  },
}));

import {
  antigravityDirectFetch,
  antigravityOAuthDirectFetch,
  resetAntigravityTransports,
} from "open-sse/providers/antigravityClient.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

afterEach(() => {
  resetAntigravityTransports();
  vi.resetAllMocks();
});

const target = "https://example.invalid/api";
const firstProxy = "http://account-one:first-password@proxy.invalid:8080";
const secondProxy = "http://account-two:second-password@proxy.invalid:8080";

it("routes proxied requests through isolated undici ProxyAgents when the native runtime is missing", async () => {
  mocks.load.mockRejectedValue(new Error("native dependency unavailable"));
  mocks.ProxyAgent.mockImplementation((opts) => ({ uri: opts.uri, close: vi.fn() }));
  mocks.direct.mockImplementation(async () => new Response("ok", { status: 200 }));

  const r1 = await antigravityDirectFetch(target, {}, firstProxy);
  const r2 = await antigravityDirectFetch(target, {}, secondProxy);
  const r3 = await antigravityOAuthDirectFetch(target, {}, firstProxy);

  expect(r1.headers.get("x-9r-proxy-via")).toBe("http://proxy.invalid:8080");
  expect(r2.headers.get("x-9r-proxy-via")).toBe("http://proxy.invalid:8080");
  expect(r3.headers.get("x-9r-proxy-via")).toBe("http://proxy.invalid:8080");

  expect(mocks.ProxyAgent.mock.calls.map(([opts]) => opts.uri)).toEqual([firstProxy, secondProxy]);
  expect(mocks.direct.mock.calls.map(([, init]) => init.dispatcher?.uri))
    .toEqual([firstProxy, secondProxy, firstProxy]);
});

it("fails closed on invalid or unsupported proxy URLs when the native runtime is missing", async () => {
  mocks.load.mockRejectedValue(new Error("native dependency unavailable"));

  await expect(antigravityDirectFetch(target, {}, "not-a-valid-proxy-url")).rejects.toThrow(/Invalid proxy URL/);
  await expect(antigravityDirectFetch(target, {}, "ftp://proxy.invalid:21")).rejects.toThrow(/Unsupported proxy protocol/);
  expect(mocks.direct).not.toHaveBeenCalled();

  mocks.ProxyAgent.mockImplementation(() => {
    throw new Error("proxy agent init failed");
  });
  await expect(antigravityDirectFetch(target, {}, firstProxy)).rejects.toThrow(/proxy agent init failed/);
  expect(mocks.direct).not.toHaveBeenCalled();
});

it("routes SOCKS proxy fallback through SocksProxyAgent without direct undici fetch", async () => {
  mocks.load.mockRejectedValue(new Error("native dependency unavailable"));
  mocks.SocksProxyAgent.mockImplementation(() => {
    throw new Error("socks connect failed");
  });

  await expect(antigravityDirectFetch(target, {}, "socks5://user:pass@127.0.0.1:1080"))
    .rejects.toThrow(/socks connect failed/);
  expect(mocks.SocksProxyAgent).toHaveBeenCalledWith("socks5://user:pass@127.0.0.1:1080");
  expect(mocks.direct).not.toHaveBeenCalled();

  resetAntigravityTransports();
  mocks.SocksProxyAgent.mockImplementation(() => new http.Agent());
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, body: Buffer.concat(chunks).toString() }));
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const port = upstream.address().port;
  try {
    const res = await antigravityDirectFetch(
      `http://127.0.0.1:${port}/v1internal:loadCodeAssist`,
      { method: "POST", headers: { Authorization: "Bearer tok" }, body: "{}" },
      "socks5://user:pass@127.0.0.1:1080"
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, body: "{}" });
    expect(res.headers.get("x-9r-proxy-via")).toBe("socks5://127.0.0.1:1080");
    expect(mocks.direct).not.toHaveBeenCalled();
  } finally {
    upstream.close();
  }
});

it("passes strictProxy through proxyAwareFetch using the fallback HTTP proxy tunnel", async () => {
  mocks.load.mockRejectedValue(new Error("native dependency unavailable"));
  const actualUndici = await vi.importActual("undici");
  mocks.ProxyAgent.mockImplementation((opts) => new actualUndici.ProxyAgent(opts));
  mocks.direct.mockImplementation((...args) => actualUndici.fetch(...args));

  // Local upstream HTTP server + HTTP proxy server (plain HTTP forwarding via ProxyAgent)
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  let proxiedHits = 0;
  const proxy = http.createServer((req, res) => {
    proxiedHits++;
    const targetUrl = new URL(req.url);
    const fwd = http.request({
      hostname: targetUrl.hostname,
      port: targetUrl.port,
      path: targetUrl.pathname + targetUrl.search,
      method: req.method,
      headers: req.headers,
    }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    req.pipe(fwd);
  });
  proxy.on("connect", (req, clientSocket, head) => {
    proxiedHits++;
    const [host, port] = req.url.split(":");
    const srvSocket = net.connect(Number(port), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) srvSocket.write(head);
      srvSocket.pipe(clientSocket);
      clientSocket.pipe(srvSocket);
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxy.address().port;

  try {
    const res = await proxyAwareFetch(
      `http://127.0.0.1:${upstreamPort}/v1internal:loadCodeAssist`,
      {
        method: "POST",
        headers: { Authorization: "Bearer tok" },
        body: "{}",
        directFetch: antigravityDirectFetch,
      },
      {
        enabled: true,
        url: `http://127.0.0.1:${proxyPort}`,
        strictProxy: true,
      }
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, url: "/v1internal:loadCodeAssist" });
    expect(res.headers.get("x-9r-proxy-via")).toBe(`http://127.0.0.1:${proxyPort}`);
    expect(proxiedHits).toBe(1);
  } finally {
    upstream.close();
    proxy.close();
  }
});

it("shares a transport only for the same authenticated proxy", async () => {
  mocks.createTransport.mockImplementation(({ proxy }) => ({ proxy }));
  mocks.request.mockImplementation(async () => new Response("ok"));
  mocks.load.mockResolvedValue({ createTransport: mocks.createTransport, fetch: mocks.request });

  await antigravityDirectFetch(target, {}, firstProxy);
  await antigravityDirectFetch(target, {}, secondProxy);
  await antigravityOAuthDirectFetch(target, {}, firstProxy);

  expect(mocks.createTransport.mock.calls.map(([options]) => options.proxy)).toEqual([firstProxy, secondProxy]);
  expect(mocks.request.mock.calls.map(([, options]) => options.transport.proxy))
    .toEqual([firstProxy, secondProxy, firstProxy]);
});
