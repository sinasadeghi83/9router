// Guards D3: antigravity 429/503 retry merged into base via computeRetryDelay hook.
import { describe, it, expect } from "vitest";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import antigravity from "../../open-sse/providers/registry/antigravity.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const MAX = 10000;
function res(status, headers = {}, body = null) {
  return {
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    clone: () => ({ text: async () => (body == null ? "" : JSON.stringify(body)) }),
  };
}

describe("antigravity computeRetryDelay hook (D3)", () => {
  const ag = new AntigravityExecutor();

  it("uses Retry-After header (seconds → ms) when within cap", async () => {
    expect(await ag.computeRetryDelay(res(429, { "retry-after": "5" }), 1)).toBe(5000);
  });

  it("vetoes (false) when Retry-After exceeds cap", async () => {
    expect(await ag.computeRetryDelay(res(429, { "retry-after": "60" }), 1)).toBe(false);
  });

  it("parses retry time from error body when no header", async () => {
    const r = res(429, {}, { error: { message: "quota will reset after 3s" } });
    expect(await ag.computeRetryDelay(r, 1)).toBe(3000);
  });

  it("exponential backoff for 429 when no retry info", async () => {
    expect(await ag.computeRetryDelay(res(429), 1)).toBe(Math.min(1000 * 2 ** 1, MAX));
    expect(await ag.computeRetryDelay(res(429), 3)).toBe(Math.min(1000 * 2 ** 3, MAX));
  });

  it("503 without retry info → transient backoff", async () => {
    expect(await ag.computeRetryDelay(res(503), 1)).toBe(2000);
  });

  it("retries Antigravity agent terminated body even when status is not 429", async () => {
    const r = res(500, {}, { error: { message: "Agent execution terminated due to error" } });
    expect(await ag.computeRetryDelay(r, 1)).toBe(2000);
  });

  it("retries high traffic body", async () => {
    const r = res(500, {}, { error: { message: "Our servers are experiencing high traffic" } });
    expect(await ag.computeRetryDelay(r, 2)).toBe(4000);
  });

  it("does not retry non-transient 400 errors", async () => {
    const r = res(400, {}, { error: { message: "Invalid request" } });
    expect(await ag.computeRetryDelay(r, 1)).toBe(false);
  });

  it("deduplicates sanitized tool names", () => {
    const out = ag.transformRequest("claude-opus-4-6-thinking", {
      request: {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        tools: [{ functionDeclarations: [
          { name: "read/file", parameters: { type: "object", properties: {} } },
          { name: "read file", parameters: { type: "object", properties: {} } },
          { name: "read/file", parameters: { type: "object", properties: {} } },
        ] }],
      },
    }, true, { projectId: "project-1", connectionId: "conn-1" });

    expect(out.request.tools[0].functionDeclarations.map(fn => fn.name)).toEqual(["read_file"]);
  });

  it("registry uses the daily ACP cloudcode host and user agent", () => {
    expect(antigravity.transport.baseUrls).toEqual(["https://daily-cloudcode-pa.googleapis.com"]);
    expect(antigravity.transport.headers["User-Agent"]).toMatch(/^antigravity\/acp\/1\.5\.2 \(aidev_client; os_type=[a-z0-9]+; arch=[a-z0-9]+; host_path=zed\/1\.30\.2; proxy_client=antigravity\/sdk\)$/);
  });

  it("buildHeaders matches the ACP header set", () => {
    ag._lastSessionId = "sess-123";
    const h = ag.buildHeaders({ accessToken: "tok" }, true);
    expect(h["User-Agent"]).toMatch(/^antigravity\/acp\/1\.5\.2 \(aidev_client; os_type=[a-z0-9]+; arch=[a-z0-9]+; host_path=zed\/1\.30\.2; proxy_client=antigravity\/sdk\)$/);
    expect(h["Content-Type"]).toBe("application/json");
    expect(h["Authorization"]).toBe("Bearer tok");
    expect(h).not.toHaveProperty("X-Machine-Session-Id");
    expect(h).not.toHaveProperty("x-request-source");
    // The desktop client sends no Accept header, not even for SSE: response
    // framing comes from the endpoint verb and ?alt=sse, not from Accept.
    expect(h).not.toHaveProperty("Accept");
  });

  it("transforms chat requests into the ACP envelope with the 65535 cap", () => {
    const out = ag.transformRequest("claude-opus-4-6-thinking", {
      request: {
        contents: [
          { role: "user", parts: [{ text: "hi" }] },
          { role: "model", parts: [{ text: "hello" }] },
        ],
        generationConfig: { maxOutputTokens: 90000 },
        sessionId: "-3750763034362895579",
      },
    }, true, { projectId: "project-1", connectionId: "conn-1" });

    expect(Object.keys(out).sort()).toEqual(["model", "project", "request"]);
    expect(out.project).toBe("project-1");
    expect(out).not.toHaveProperty("requestId");
    expect(out).not.toHaveProperty("userAgent");
    expect(out).not.toHaveProperty("requestType");
    expect(out.request.generationConfig.maxOutputTokens).toBe(65535);
  });
  it.each([
    ["gemini-4-hydrogen-low", true, "streamGenerateContent"],
    ["gemini-4-hydrogen-low", false, "generateContent"],
    ["gemini-3.1-flash-image", false, "generateContent"],
  ])("serializes the project ID for %s (stream=%s)", (model, stream, method) => {
    const out = ag.transformRequest(model, {
      request: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    }, stream, { projectId: { id: " project-1 " } });

    expect(ag.buildUrl(model, stream)).toContain(`:${method}`);
    expect(JSON.parse(ag.serializeBody(out)).project).toBe("project-1");
  });

  it("keeps project scalar after translating a streaming Responses request", () => {
    const model = "gemini-4-hydrogen-low";
    const credentials = { projectId: "project-1" };
    const translated = translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.ANTIGRAVITY, model, {
      model,
      input: "Hello",
      stream: true,
    }, true, credentials, "antigravity");
    const request = JSON.parse(ag.serializeBody(ag.transformRequest(model, translated, true, credentials)));

    expect(request.project).toBe("project-1");
    expect(request.request.contents[0].parts).toContainEqual({ text: "Hello" });
  });

});
