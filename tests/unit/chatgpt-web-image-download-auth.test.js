import { describe, it, expect, vi, afterEach } from "vitest";

// Security regression coverage for upstream 33d4997e ("send auth headers when
// downloading generated image files"): the file URL returned by the attachment
// endpoint lives on chatgpt.com and needs the session headers, but those same
// headers are Authorization / Cookie / sentinel tokens. Forwarding them must be
// strictly origin-scoped and every off-origin hop must be SSRF-guarded, so a
// malicious download_url or a 30x can never exfiltrate the token or reach an
// internal address.

const { downloadUrl } = await import("../../open-sse/executors/chatgpt-web/imageGenHttp.js");

const BASE_URL = "https://chatgpt.com";
// Public IP literal (example.com's address) — no DNS lookup, so the SSRF guard's
// literal-IP path is exercised and the test stays offline.
const PUBLIC_IP = "93.184.216.34";
const CROSS_ORIGIN_FILE = `https://${PUBLIC_IP}/image.png`;
const CROSS_ORIGIN_SIGNED = `https://${PUBLIC_IP}/signed.png`;

const SESSION_HEADERS = {
  "OpenAI-Sentinel-Chat-Requirements-Token": "sentinel-requirements-token",
  "OpenAI-Sentinel-Proof-Token": "sentinel-proof-token",
  Authorization: "Bearer super-secret-access-token",
  "User-Agent": "Mozilla/5.0 (security-test)",
  Cookie: "__Secure-next-auth.session-token=super-secret-cookie; cf_clearance=abc123",
};

const SECRET_VALUES = [
  "super-secret-access-token",
  "super-secret-cookie",
  "sentinel-requirements-token",
  "sentinel-proof-token",
];

const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGE_B64 = Buffer.from(IMAGE_BYTES).toString("base64");

function imageResponse() {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "image/png; charset=binary" }),
    arrayBuffer: async () => IMAGE_BYTES.buffer,
  };
}

function emptyResponse() {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "image/png" }),
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function redirectResponse(location, status = 302) {
  return {
    ok: false,
    status,
    headers: new Headers({ location }),
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function errorResponse(status = 403) {
  return { ok: false, status, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0) };
}

let fetchCalls;
function stubFetch(handler) {
  fetchCalls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input, init = {}) => {
      fetchCalls.push({ url: String(input), init });
      return handler(String(input), init, fetchCalls.length);
    })
  );
}

const headersOf = (call) => Object.fromEntries(new Headers(call.init.headers ?? {}).entries());

function expectNoCredentials(call) {
  const sent = new Headers(call.init.headers ?? {});
  expect(call.init.headers, "off-origin hop must omit headers entirely").toBeUndefined();
  expect(sent.has("authorization")).toBe(false);
  expect(sent.has("cookie")).toBe(false);
  for (const [name] of sent.entries()) {
    expect(name).not.toMatch(/sentinel/i);
  }
  const serialized = JSON.stringify(Object.fromEntries(sent.entries()));
  for (const secret of SECRET_VALUES) expect(serialized).not.toContain(secret);
}

afterEach(() => {
  vi.unstubAllGlobals();
  fetchCalls = [];
});

describe("downloadUrl: same-origin chatgpt.com file URL", () => {
  it("sends Authorization, Cookie, User-Agent and sentinel headers to the origin and returns the image", async () => {
    stubFetch(() => imageResponse());
    const url = `${BASE_URL}/backend-api/files/file_00000000abcdef/download?token=xyz`;

    const media = await downloadUrl(url, undefined, { baseUrl: BASE_URL, headers: SESSION_HEADERS });

    expect(media).toEqual({ b64: IMAGE_B64, mime: "image/png" });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe(url);
    expect(fetchCalls[0].init.redirect).toBe("manual");

    const sent = headersOf(fetchCalls[0]);
    expect(sent.authorization).toBe("Bearer super-secret-access-token");
    expect(sent.cookie).toBe(SESSION_HEADERS.Cookie);
    expect(sent["user-agent"]).toBe(SESSION_HEADERS["User-Agent"]);
    expect(sent["openai-sentinel-chat-requirements-token"]).toBe("sentinel-requirements-token");
    expect(sent["openai-sentinel-proof-token"]).toBe("sentinel-proof-token");
  });

  it("resolves a relative download URL against baseUrl and still sends the session headers", async () => {
    stubFetch(() => imageResponse());

    const media = await downloadUrl("/backend-api/files/file_relative/download", undefined, {
      baseUrl: BASE_URL,
      headers: SESSION_HEADERS,
    });

    expect(media).toEqual({ b64: IMAGE_B64, mime: "image/png" });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe(`${BASE_URL}/backend-api/files/file_relative/download`);
    expect(headersOf(fetchCalls[0]).authorization).toBe("Bearer super-secret-access-token");
  });
});

describe("downloadUrl: off-origin downloads never receive session credentials", () => {
  it("strips Authorization, Cookie and sentinel headers for a cross-origin public file URL", async () => {
    stubFetch(() => imageResponse());

    const media = await downloadUrl(CROSS_ORIGIN_FILE, undefined, {
      baseUrl: BASE_URL,
      headers: SESSION_HEADERS,
    });

    expect(media).toEqual({ b64: IMAGE_B64, mime: "image/png" });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe(CROSS_ORIGIN_FILE);
    expect(fetchCalls[0].init.redirect).toBe("manual");
    expectNoCredentials(fetchCalls[0]);
  });

  it("sends auth on the same-origin hop and strips every credential on the cross-origin redirect hop", async () => {
    stubFetch((url) => (url.startsWith(`${BASE_URL}/`) ? redirectResponse(CROSS_ORIGIN_SIGNED) : imageResponse()));

    const media = await downloadUrl(`${BASE_URL}/backend-api/files/file_redirect/download`, undefined, {
      baseUrl: BASE_URL,
      headers: SESSION_HEADERS,
    });

    expect(media).toEqual({ b64: IMAGE_B64, mime: "image/png" });
    expect(fetchCalls).toHaveLength(2);

    // Hop 1 — same origin: the credential-bearing request that the fix requires.
    expect(fetchCalls[0].url).toBe(`${BASE_URL}/backend-api/files/file_redirect/download`);
    const hop1 = headersOf(fetchCalls[0]);
    expect(hop1.authorization).toBe("Bearer super-secret-access-token");
    expect(hop1.cookie).toBe(SESSION_HEADERS.Cookie);
    expect(hop1["openai-sentinel-proof-token"]).toBe("sentinel-proof-token");

    // Hop 2 — off origin: no headers object at all.
    expect(fetchCalls[1].url).toBe(CROSS_ORIGIN_SIGNED);
    expectNoCredentials(fetchCalls[1]);

    const hop2 = JSON.stringify(fetchCalls[1].init);
    for (const secret of SECRET_VALUES) expect(hop2).not.toContain(secret);
  });

  it.each([301, 302, 303, 307, 308])("strips credentials when a same-origin %i redirect leaves the origin", async (status) => {
    stubFetch((url) => (url.startsWith(`${BASE_URL}/`) ? redirectResponse(CROSS_ORIGIN_SIGNED, status) : imageResponse()));

    const media = await downloadUrl(`${BASE_URL}/backend-api/files/file_status_redirect/download`, undefined, {
      baseUrl: BASE_URL,
      headers: SESSION_HEADERS,
    });

    expect(media).toEqual({ b64: IMAGE_B64, mime: "image/png" });
    expect(fetchCalls).toHaveLength(2);
    expect(headersOf(fetchCalls[0]).authorization).toBe("Bearer super-secret-access-token");
    expectNoCredentials(fetchCalls[1]);
  });
});

describe("downloadUrl: SSRF guard on off-origin targets", () => {
  it("blocks cross-origin private/loopback/metadata IPs without ever calling fetch", async () => {
    stubFetch(() => imageResponse());

    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1:8080/secret",
      "http://10.0.0.5/internal.png",
      "http://192.168.1.10/router.png",
      "http://[::1]/secret",
    ]) {
      const media = await downloadUrl(url, undefined, { baseUrl: BASE_URL, headers: SESSION_HEADERS });
      expect(media, url).toBeNull();
    }

    expect(fetchCalls).toHaveLength(0);
  });

  it("blocks a same-origin redirect that targets an internal metadata IP", async () => {
    stubFetch(() => redirectResponse("http://169.254.169.254/latest/meta-data/"));

    const media = await downloadUrl(`${BASE_URL}/backend-api/files/file_redirect_internal/download`, undefined, {
      baseUrl: BASE_URL,
      headers: SESSION_HEADERS,
    });

    expect(media).toBeNull();
    // Only the trusted same-origin hop ran; the internal target was never fetched.
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe(`${BASE_URL}/backend-api/files/file_redirect_internal/download`);
  });

  it("blocks a same-origin redirect that targets a loopback service", async () => {
    stubFetch(() => redirectResponse("http://127.0.0.1:8080/secret"));

    const media = await downloadUrl(`${BASE_URL}/backend-api/files/file_redirect_loopback/download`, undefined, {
      baseUrl: BASE_URL,
      headers: SESSION_HEADERS,
    });

    expect(media).toBeNull();
    expect(fetchCalls).toHaveLength(1);
  });
});

describe("downloadUrl: disallowed protocols and failed responses", () => {
  it("returns null for non-http(s) schemes without calling fetch", async () => {
    stubFetch(() => imageResponse());

    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/plain;base64,aGk=",
      "ftp://example.com/image.png",
    ]) {
      const media = await downloadUrl(url, undefined, { baseUrl: BASE_URL, headers: SESSION_HEADERS });
      expect(media, url).toBeNull();
    }

    expect(fetchCalls).toHaveLength(0);
  });

  it("returns null for an invalid URL", async () => {
    stubFetch(() => imageResponse());

    expect(await downloadUrl("http://[invalid", undefined, { baseUrl: BASE_URL, headers: SESSION_HEADERS })).toBeNull();
    expect(fetchCalls).toHaveLength(0);
  });

  it("refuses a redirect to a non-http scheme", async () => {
    stubFetch(() => redirectResponse("file:///etc/passwd"));

    const media = await downloadUrl(`${BASE_URL}/backend-api/files/file_bad_scheme_redirect/download`, undefined, {
      baseUrl: BASE_URL,
      headers: SESSION_HEADERS,
    });

    expect(media).toBeNull();
    expect(fetchCalls).toHaveLength(1);
    for (const call of fetchCalls) expect(call.url).not.toContain("etc/passwd");
  });

  it("returns null for a non-ok final response and for an empty body", async () => {
    stubFetch(() => errorResponse(403));
    expect(await downloadUrl(`${BASE_URL}/backend-api/files/file_403/download`, undefined, {
      baseUrl: BASE_URL,
      headers: SESSION_HEADERS,
    })).toBeNull();

    stubFetch(() => emptyResponse());
    expect(await downloadUrl(`${BASE_URL}/backend-api/files/file_empty/download`, undefined, {
      baseUrl: BASE_URL,
      headers: SESSION_HEADERS,
    })).toBeNull();
  });
});

describe("downloadUrl: bounded redirect loop", () => {
  it("returns null once the redirect chain exceeds the maximum number of hops", async () => {
    let hop = 0;
    stubFetch(() => redirectResponse(`${BASE_URL}/loop/${++hop}`));

    const media = await downloadUrl(`${BASE_URL}/loop/0`, undefined, { baseUrl: BASE_URL, headers: SESSION_HEADERS });

    expect(media).toBeNull();
    // 5 redirects are followed; the 6th hop's redirect is refused, so the chain
    // is bounded (fetch is never called in an unbounded loop).
    expect(fetchCalls).toHaveLength(6);
    expect(fetchCalls.every((call) => call.url.startsWith(`${BASE_URL}/loop/`))).toBe(true);
  });

  it("follows a bounded same-origin redirect chain to a successful download", async () => {
    let hop = 0;
    stubFetch(() => (hop < 3 ? redirectResponse(`${BASE_URL}/chain/${++hop}`) : imageResponse()));

    const media = await downloadUrl(`${BASE_URL}/chain/0`, undefined, { baseUrl: BASE_URL, headers: SESSION_HEADERS });

    expect(media).toEqual({ b64: IMAGE_B64, mime: "image/png" });
    expect(fetchCalls).toHaveLength(4);
    for (const call of fetchCalls) expect(headersOf(call).authorization).toBe("Bearer super-secret-access-token");
  });
});
