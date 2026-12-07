// Guards the 2ed59a16 429 re-send limits: no fabricated project id, a per-request
// upstream-429 budget, local replay of an identical refused body, a first-SSE-event
// watchdog, Claude tool-result normalization, Gemini 4 sampling removal, and the clean
// Zed ACP envelope (project/model/request only).
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

// The readiness watchdog reads this once at module load; keep the timeout test fast.
process.env.ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS = "25";

const { AntigravityExecutor } = await import("../../open-sse/executors/antigravity.js");
const {
  ANTIGRAVITY_429_ATTEMPTS_DEFAULT,
  ANTIGRAVITY_REFUSAL_REPLAY_MARKER,
  getActiveAntigravityRefusal,
  resetAntigravity429GuardForTests,
} = await import("../../open-sse/services/antigravity429Guard.js");

const BARE = JSON.stringify({ error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" } });
const QUOTA = JSON.stringify({ error: { code: 429, message: "Individual quota reached. Resets in 1h.", status: "RESOURCE_EXHAUSTED" } });

const jsonResponse = (status, body) => new Response(body, { status, headers: { "content-type": "application/json" } });
const sseResponse = (events) => new Response(
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
  { status: 200, headers: { "content-type": "text/event-stream" } },
);
const stalledResponse = () => new Response(new ReadableStream({ start() {} }), {
  status: 200,
  headers: { "content-type": "text/event-stream" },
});
const closedResponse = () => new Response(new ReadableStream({ start(controller) { controller.close(); } }), {
  status: 200,
  headers: { "content-type": "text/event-stream" },
});

const contents = () => [{ role: "user", parts: [{ text: "hi" }] }];

const run = (ag, overrides = {}) => ag.execute({
  model: "gemini-4-hydrogen",
  body: { model: "gemini-4-hydrogen-high", request: { contents: contents(), generationConfig: {} } },
  stream: false,
  credentials: { accessToken: "t", projectId: "p", connectionId: "c" },
  ...overrides,
});

beforeEach(() => {
  fetchMock.mockReset();
  resetAntigravity429GuardForTests();
});

describe("missing project id", () => {
  it("fails fast with 422 instead of sending a made-up project", async () => {
    const { response } = await run(new AntigravityExecutor(), {
      credentials: { accessToken: "t", connectionId: "c" },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error.message).toContain("projectId");
    expect(body.error.message).toContain("Antigravity");
  });

  it("uses a project id carried by a native request body", async () => {
    fetchMock.mockImplementation(async () => jsonResponse(200, JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] } })));
    const { response } = await run(new AntigravityExecutor(), {
      body: { model: "gemini-4-hydrogen-high", project: " body-project ", request: { contents: contents(), generationConfig: {} } },
      credentials: { accessToken: "t", connectionId: "c" },
    });
    expect(response.status).toBe(200);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).project).toBe("body-project");
  });
});

describe("per-request upstream 429 budget", () => {
  it("stops re-sending after the default budget even with retries configured", async () => {
    const ag = new AntigravityExecutor();
    ag.computeRetryDelay = async () => 0; // keep the test fast; only the budget matters
    fetchMock.mockImplementation(async () => jsonResponse(429, QUOTA));

    const { response } = await run(ag);
    expect(response.status).toBe(429);
    expect(ANTIGRAVITY_429_ATTEMPTS_DEFAULT).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(ANTIGRAVITY_429_ATTEMPTS_DEFAULT);
  });

  it("shrinks to one upstream call when the env budget is 1", async () => {
    vi.stubEnv("ANTIGRAVITY_MAX_429_ATTEMPTS", "1");
    try {
      const ag = new AntigravityExecutor();
      ag.computeRetryDelay = async () => 0;
      fetchMock.mockImplementation(async () => jsonResponse(429, QUOTA));
      const { response } = await run(ag);
      expect(response.status).toBe(429);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("local refusal replay", () => {
  it("answers an identical refused body without calling upstream again", async () => {
    const ag = new AntigravityExecutor();
    fetchMock.mockImplementation(async () => jsonResponse(429, BARE));

    const first = await run(ag);
    expect(first.response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getActiveAntigravityRefusal(ag.refusalKey(first.transformedBody, { connectionId: "c" }))).not.toBeNull();

    const second = await run(ag);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const text = await second.response.text();
    expect(text).toContain(ANTIGRAVITY_REFUSAL_REPLAY_MARKER);
    // A local replay is a verdict on this request, not on the account.
    expect(ag.parseError(second.response, text).status).toBe(400);
  });
});

describe("first SSE event watchdog", () => {
  const ag = () => new AntigravityExecutor();

  it("returns 504 when the upstream never sends an event", async () => {
    fetchMock.mockImplementation(async () => stalledResponse());
    const { response } = await run(ag(), { stream: true });
    expect(response.status).toBe(504);
    expect((await response.json()).error.message).toContain("no stream data");
  });

  it("returns 502 when the stream closes before its first event", async () => {
    fetchMock.mockImplementation(async () => closedResponse());
    const { response } = await run(ag(), { stream: true });
    expect(response.status).toBe(502);
    expect((await response.json()).error.message).toContain("closed the stream");
  });

  it("passes a valid stream through unchanged", async () => {
    fetchMock.mockImplementation(async () => sseResponse([
      { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] },
    ]));
    const { response } = await run(ag(), { stream: true });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('"text":"ok"');
    expect(text).toContain('"finishReason":"STOP"');
    expect(text.startsWith("data: ")).toBe(true);
  });

  it("does not peek a buffered (non-streaming) response", async () => {
    const upstream = jsonResponse(200, JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] } }));
    fetchMock.mockImplementation(async () => upstream);
    const { response } = await run(ag(), { stream: false });
    expect(response).toBe(upstream);
  });
});

describe("Claude tool-result turn normalization", () => {
  it("drops <total_tokens> and puts functionResponse parts first", () => {
    const ag = new AntigravityExecutor();
    const out = ag.transformRequest("claude-sonnet-4-6", {
      model: "claude-sonnet-4-6",
      request: {
        contents: [{
          role: "user",
          parts: [
            { text: "<total_tokens>1234 tokens used</total_tokens>" },
            { text: "tool output" },
            { functionResponse: { id: "call-1", name: "ls", response: { result: "a.txt" } } },
          ],
        }],
      },
    }, false, { projectId: "p", connectionId: "c" });

    const parts = out.request.contents[0].parts;
    expect(parts[0]).toHaveProperty("functionResponse");
    expect(JSON.stringify(parts)).not.toContain("total_tokens");
    expect(parts.some((part) => part.text === "tool output")).toBe(true);
  });

  it("leaves Gemini tool-result turns alone", () => {
    const ag = new AntigravityExecutor();
    const out = ag.transformRequest("gemini-3.8-flash-tiered", {
      model: "gemini-3.8-flash-tiered",
      request: {
        contents: [{
          role: "user",
          parts: [
            { text: "<total_tokens>1234 tokens used</total_tokens>" },
            { functionResponse: { id: "call-1", name: "ls", response: { result: "a.txt" } } },
          ],
        }],
      },
    }, false, { projectId: "p", connectionId: "c" });

    const parts = out.request.contents[0].parts;
    expect(parts[0].text).toContain("<total_tokens>");
  });
});

describe("Gemini 4 sampling params", () => {
  const samplingBody = (model) => ({
    model,
    request: {
      contents: contents(),
      generationConfig: { temperature: 0.7, topP: 0.9, topK: 5, maxOutputTokens: 100 },
    },
  });

  it("strips temperature/topP/topK for Gemini 4 models", () => {
    const out = new AntigravityExecutor().transformRequest("gemini-4-hydrogen", samplingBody("gemini-4-hydrogen"), false, { projectId: "p" });
    expect(out.request.generationConfig).not.toHaveProperty("temperature");
    expect(out.request.generationConfig).not.toHaveProperty("topP");
    expect(out.request.generationConfig).not.toHaveProperty("topK");
    expect(out.request.generationConfig.maxOutputTokens).toBe(100);
  });

  it("keeps them for Gemini 3 models", () => {
    const out = new AntigravityExecutor().transformRequest("gemini-3.8-flash", samplingBody("gemini-3.8-flash"), false, { projectId: "p" });
    expect(out.request.generationConfig.temperature).toBe(0.7);
    expect(out.request.generationConfig.topP).toBe(0.9);
    expect(out.request.generationConfig.topK).toBe(5);
  });
});

describe("Zed ACP envelope parity", () => {
  it("keeps the agent envelope to project/model/request", () => {
    const out = new AntigravityExecutor().transformRequest("gemini-4-hydrogen", {
      model: "gemini-4-hydrogen",
      request: { contents: contents(), sessionId: "123" },
    }, true, { projectId: "project-1", connectionId: "conn-1" });

    expect(Object.keys(out)).toEqual(["project", "model", "request"]);
    expect(out.project).toBe("project-1");
    expect(out).not.toHaveProperty("labels");
    expect(out).not.toHaveProperty("requestId");
    expect(out).not.toHaveProperty("userAgent");
    expect(out).not.toHaveProperty("requestType");
    expect(out.request).not.toHaveProperty("labels");
    expect(out.request).not.toHaveProperty("requestId");
    expect(out.request).not.toHaveProperty("userAgent");
  });

  it("keeps the image envelope to project/model/request and normalizes the project", () => {
    const out = new AntigravityExecutor().transformRequest("gemini-3.1-flash-image", {
      model: "gemini-3.1-flash-image",
      request: { contents: contents() },
    }, false, { projectId: { id: " image-project " } });

    expect(Object.keys(out).sort()).toEqual(["model", "project", "request"]);
    expect(out.project).toBe("image-project");
    expect(out).not.toHaveProperty("requestId");
    expect(out).not.toHaveProperty("userAgent");
  });
});
