import crypto from "crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { ANTIGRAVITY_HEADERS, ANTIGRAVITY_DEFAULT_SYSTEM, applyAntigravityPromptRewrites } from "../config/appConstants.js";
import { GEMINI_ROLE } from "../translator/schema/roles.js";
import { HTTP_STATUS, STREAM_FIRST_CHUNK_TIMEOUT_MS } from "../config/runtimeConfig.js";
import { resolveSessionId, toNumericSessionId } from "../utils/sessionManager.js";
import { requestAntigravityTokenRefresh } from "../services/tokenRefresh/providers.js";
import { cleanJSONSchemaForAntigravity, normalizeGeminiContents } from "../translator/formats/gemini.js";
import { DEFAULT_THINKING_AG_SIGNATURE, DEFAULT_THINKING_GEMINI_CLI_SIGNATURE } from "../config/defaultThinkingSignature.js";
import { getGeminiThoughtSignature, getGeminiThoughtSignatureSync } from "../services/thoughtSignatureStore.js";
import { GEMINI_LONG_DECODE_MAX_OUTPUT, supportsGeminiLongDecode, wantsGeminiLongDecode, withGeminiLongDecode } from "../utils/geminiLongDecode.js";
import { antigravityDirectFetch } from "../providers/antigravityClient.js";
import { stringifyPythonJson } from "../providers/antigravityAcp.js";
import { normalizeCloudCodeProjectId } from "../services/usage/shared.js";
import { isGemini4Model } from "../providers/capabilities.js";
import { errorResponse } from "../utils/error.js";
import {
  buildAntigravityRefusalReplayResponse,
  fingerprintAntigravityRequest,
  getActiveAntigravityRefusal,
  getAntigravity429RequestBudget,
  isAntigravityRefusalReplay,
  rememberAntigravity429Refusal,
} from "../services/antigravity429Guard.js";

// Sanitize function name: Gemini requires [a-zA-Z_][a-zA-Z0-9_.:\-]{0,63}
function sanitizeFunctionName(name) {
  if (!name) return "_unknown";
  let s = name.replace(/[^a-zA-Z0-9_.:\-]/g, "_");
  if (!/^[a-zA-Z_]/.test(s)) s = "_" + s;
  return s.substring(0, 64);
}

const MAX_RETRY_AFTER_MS = 10000;
const ANTIGRAVITY_TRANSIENT_RETRY_MAX_MS = 15000;
// The ACP agent's SDK sent generationConfig.maxOutputTokens 65535 in the
// captured streamGenerateContent request.
const MAX_ANTIGRAVITY_OUTPUT_TOKENS = 65535;
// Claude Code serialises a rolling token-budget notice as a user text block; Vertex
// rejects it when the same turn is a tool result.
const TOTAL_TOKENS_BLOCK_RE = /^<total_tokens>[\s\S]*<\/total_tokens>$/;


const ANTIGRAVITY_TRANSIENT_ERROR_PATTERNS = [
  /high\s+traffic/i,
  /agent\s+(execution\s+)?terminated\s+due\s+to\s+error/i,
  /capacity/i,
  /temporarily\s+unavailable/i,
  /timeout/i,
  /stream\s+(ended|closed|terminated|interrupted)/i,
  /empty\s+response/i,
];

// Antigravity refuses some requests — e.g. a system prompt carrying fingerprinted third-party
// agent text (see ANTIGRAVITY_PROMPT_REWRITES) — with a bare gRPC RESOURCE_EXHAUSTED: this generic
// message and no details. Real quota errors carry reset info ("Individual quota reached ... Resets
// in 1h56m", quotaResetTimeStamp, retryDelay). The bare form repeats for the same body every time,
// so it is request-scoped: retrying, refreshing quota, or locking the account cannot help.
const ANTIGRAVITY_BARE_EXHAUSTED_MESSAGE = /^Resource has been exhausted \(e\.g\. check quota\)\.?$/;
export const ANTIGRAVITY_PROMPT_REJECTED_MESSAGE = "Antigravity rejected this request (upstream 429 RESOURCE_EXHAUSTED with no quota details, so this is not your quota). "
  + "Antigravity refuses system prompts that carry certain third-party agent text. 9router rewrites the known strings "
  + "(ANTIGRAVITY_PROMPT_REWRITES) and retries a refused prompt once with the system text moved into the first user turn, "
  + "but this request was still refused.";

export function isAntigravityPromptRejection(status, bodyText) {
  if (status !== HTTP_STATUS.RATE_LIMITED || !bodyText) return false;
  let err;
  try { err = JSON.parse(bodyText)?.error; } catch { return false; }
  if (err?.status !== "RESOURCE_EXHAUSTED") return false;
  if (!ANTIGRAVITY_BARE_EXHAUSTED_MESSAGE.test(String(err.message || "").trim())) return false;
  return !(Array.isArray(err.details) && err.details.length > 0);
}

// Read an upstream error body once and keep it readable for later callers. proxyAwareFetch's
// DNS-bypass path (the default for Antigravity's Google hosts) returns a plain object with no
// clone(), and its text() drains the socket, so the retry hook, the prompt-rejection check and
// parseUpstreamError must share a single read. A real Response is cloned and left untouched.
function readBodyOnce(response) {
  if (!response?._bodyTextOnce) {
    const canClone = typeof response?.clone === "function";
    const read = canClone ? () => response.clone().text()
      : typeof response?.text === "function" ? response.text.bind(response) : async () => "";
    const pending = Promise.resolve().then(read).then(t => (typeof t === "string" ? t : ""), () => "");
    response._bodyTextOnce = pending;
    if (!canClone) {
      // The original body is drained now: serve later readers from this read.
      response.text = () => pending;
      response.json = async () => JSON.parse(await pending);
    }
  }
  return response._bodyTextOnce;
}

// Antigravity fingerprints systemInstruction only: the same text sent in a user turn passes (probed
// live). Returns a copy of the envelope with the system parts moved to the front of the first user
// turn (normalizeGeminiContents merges the two), or null when there is no system text to move.
export function moveSystemInstructionToContents(body) {
  const { systemInstruction, ...request } = body?.request || {};
  const parts = (systemInstruction?.parts || []).filter(p => typeof p?.text === "string" && p.text.trim());
  if (parts.length === 0) return null;
  return { ...body, request: { ...request, contents: [{ role: GEMINI_ROLE.USER, parts }, ...(request.contents || [])] } };
}

// Vertex (Claude on Cloud Code) requires every tool_use to be followed immediately by its
// tool_result. In a pure tool-result turn, put the responses first and drop Claude Code's
// rolling `<total_tokens>` budget block, which Vertex rejects as part of a tool result.
function normalizeClaudeToolResultTurns(contents) {
  return contents.map((content) => {
    if (!content || content.role !== GEMINI_ROLE.USER || !Array.isArray(content.parts)) return content;
    const hasFunctionResponse = content.parts.some((p) => p && typeof p === "object" && p.functionResponse);
    if (!hasFunctionResponse) return content;
    // A turn that also carries functionCall is not a pure tool_result message.
    if (content.parts.some((p) => p && typeof p === "object" && p.functionCall)) return content;

    const parts = content.parts.filter((p) => !(typeof p?.text === "string" && TOTAL_TOKENS_BLOCK_RE.test(p.text.trim())));
    const responses = parts.filter((p) => p && typeof p === "object" && p.functionResponse);
    const others = parts.filter((p) => !(p && typeof p === "object" && p.functionResponse));
    return { ...content, parts: [...responses, ...others] };
  });
}

// Gemini 4 models reject sampling parameters; the native client never sends them.
function stripGemini4SamplingParams(generationConfig, model) {
  if (!generationConfig || !isGemini4Model(model)) return generationConfig;
  delete generationConfig.temperature;
  delete generationConfig.topP;
  delete generationConfig.topK;
  return generationConfig;
}

const ANTIGRAVITY_TRANSIENT_STATUSES = new Set([
  HTTP_STATUS.SERVER_ERROR,
  HTTP_STATUS.BAD_GATEWAY,
  HTTP_STATUS.SERVICE_UNAVAILABLE,
  HTTP_STATUS.GATEWAY_TIMEOUT,
]);

// Fields Google generateContent rejects (Claude/OpenAI/Qwen thinking fields set at body root by thinkingUnified.js)
const ANTIGRAVITY_REQUEST_BLACKLIST = [
  "output_config",
  "thinking",
  "reasoning_effort",
  "reasoning",
  "enable_thinking",
  "thinking_budget",
  "thinkingConfig",
];

// Strip blacklisted fields from an object (used for both body.request and top-level body)
const stripBlacklisted = obj => {
  for (const key of ANTIGRAVITY_REQUEST_BLACKLIST) delete obj[key];
};

// Image generation model name patterns
const IMAGE_MODEL_PATTERNS = [
  /image/i,
  /imagen/i,
  /image-generation/i,
];

// Detect if a model is an image generation model
function isImageModel(model) {
  if (!model) return false;
  return IMAGE_MODEL_PATTERNS.some(p => p.test(model));
}

// Parse aspect ratio / resolution from model name suffixes
// e.g. "gemini-3.1-flash-image-16x9" -> { aspectRatio: "16:9" }
// e.g. "gemini-3.1-flash-image-1024x768" -> { aspectRatio: "4:3" }
function parseImageConfig(model) {
  const config = { aspectRatio: "1:1" };
  const resMatch = model.match(/(\d+)x(\d+)$/);
  if (resMatch) {
    const w = parseInt(resMatch[1]);
    const h = parseInt(resMatch[2]);
    if (w <= 16 && h <= 16) {
      config.aspectRatio = `${w}:${h}`;
    } else {
      // Resolution like 1024x768 — derive aspect ratio
      const gcd = (a, b) => b ? gcd(b, a % b) : a;
      const d = gcd(w, h);
      config.aspectRatio = `${w/d}:${h/d}`;
    }
  }
  return config;
}

// Headers arriving is not a stream: the upstream can accept the request and then never
// emit an event. Wait for the first SSE chunk so such a request fails over instead of
// hanging until the global timeout. Peeking keeps the stream intact for the client.
const ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS =
  Number(process.env.ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS) || STREAM_FIRST_CHUNK_TIMEOUT_MS;

async function peekFirstSseEvent(response, timeoutMs) {
  const body = response?.body;
  if (!body || typeof body.getReader !== "function") return { response, timedOut: false };

  const reader = body.getReader();
  let timer = null;
  let first;
  try {
    first = await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("stream-readiness-timeout")), timeoutMs);
      }),
    ]);
  } catch (error) {
    clearTimeout(timer);
    try { await reader.cancel(); } catch { /* already released */ }
    // A client disconnect is not an upstream failure.
    if (error?.name === "AbortError") throw error;
    return {
      response,
      timedOut: error?.message === "stream-readiness-timeout",
      failed: true,
    };
  }
  clearTimeout(timer);

  // A clean close before any event is an empty stream, not a success.
  if (first.done) {
    try { await reader.cancel(); } catch { /* already released */ }
    return { response, timedOut: false, failed: true };
  }

  const stream = new ReadableStream({
    start(controller) {
      if (first.done) controller.close();
      else controller.enqueue(first.value);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return {
    response: new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
    timedOut: false,
  };
}

export class AntigravityExecutor extends BaseExecutor {
  constructor() {
    super("antigravity", PROVIDERS.antigravity);
  }

  // Every hop to Google goes through the byte-exact client transport: the real
  // language server sends HTTP/1.1 with six headers in a fixed order and a
  // Go-shaped TLS ClientHello. undici/fetch rewrites both (lowercase names,
  // accept-language, sec-fetch-mode, connection, OpenSSL hello), which is a
  // client fingerprint the backend can bucket on.
  async execute(args) {
    args = { ...args, directFetch: antigravityDirectFetch };
    // Cold RAM: a persisted tool-call signature may be the only thing standing between a
    // Gemini 4/Claude replay and a 400. Restore it before dispatch without mutating the
    // caller's envelope, and only for the model family that produced it.
    const contents = args.body?.request?.contents;
    if (Array.isArray(contents) && !isImageModel(args.model)) {
      const sessionId = args.credentials?._clientSessionId || args.body.request.sessionId;
      const model = args.body.model || args.model;
      const lookups = new Map();
      const restored = await Promise.all(contents.map(async (content) => ({
        ...content,
        parts: await Promise.all((content.parts || []).map(async (part) => {
          const id = part.functionCall?.id;
          const signature = part.thoughtSignature;
          if (!id || (signature && signature !== DEFAULT_THINKING_AG_SIGNATURE && signature !== DEFAULT_THINKING_GEMINI_CLI_SIGNATURE)) return part;
          if (!lookups.has(id)) lookups.set(id, getGeminiThoughtSignature(id, sessionId, model));
          const saved = await lookups.get(id);
          return saved ? { ...part, thoughtSignature: saved } : part;
        })),
      })));
      args = { ...args, body: { ...args.body, request: { ...args.body.request, contents: restored } } };
    }
    let result = await super.execute(args);
    // A bare 429 RESOURCE_EXHAUSTED (no quota detail) means the upstream refused the
    // request content. Remember that exact envelope so an identical re-send is answered
    // locally, then retry once with the system text moved into the first user turn, so a
    // new fingerprint costs one extra round trip instead of failing every request.
    // Image requests never send systemInstruction, so there is nothing to move for them.
    if (result?.response?.status === HTTP_STATUS.RATE_LIMITED && !isImageModel(args.model)) {
      const rejected = isAntigravityPromptRejection(
        result.response.status,
        await readBodyOnce(result.response),
      );
      if (rejected) {
        this.rememberRefusal(result.transformedBody, args.credentials, result.response);
        const moved = moveSystemInstructionToContents(args.body);
        if (moved) {
          args.log?.warn?.("ANTIGRAVITY", "System prompt rejected (fingerprinted third-party text not in ANTIGRAVITY_PROMPT_REWRITES); retrying with it in the first user turn");
          // The moved body is a new object; carry the 429 budget so this one client
          // request cannot exceed its upstream-429 allowance across both shapes.
          const spent = getAntigravity429RequestBudget(args.body);
          args = { ...args, body: moved };
          const carried = getAntigravity429RequestBudget(moved);
          carried.count = spent.count;
          result = await super.execute(args);
          if (
            result?.response?.status === HTTP_STATUS.RATE_LIMITED
            && isAntigravityPromptRejection(result.response.status, await readBodyOnce(result.response))
          ) {
            this.rememberRefusal(result.transformedBody, args.credentials, result.response);
          }
        }
      }
    }
    if (!result?.response?.ok) return result;

    // Headers arriving is not a stream: a stalled upstream should fail over instead of
    // hanging until the global timeout. Streaming clients only — a buffered response
    // legitimately sends nothing until generation is done.
    if (args.stream) {
      const readiness = await peekFirstSseEvent(result.response, ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS);
      if (readiness.timedOut) {
        args.log?.warn?.("ANTIGRAVITY", `Upstream accepted the request but sent no SSE event within ${ANTIGRAVITY_STREAM_READINESS_TIMEOUT_MS}ms`);
        return {
          ...result,
          response: errorResponse(504, "Antigravity accepted the request but returned no stream data before the readiness timeout."),
        };
      }
      if (readiness.failed) {
        args.log?.warn?.("ANTIGRAVITY", "Upstream stream ended before its first event");
        return {
          ...result,
          response: errorResponse(502, "Antigravity closed the stream before sending any data."),
        };
      }
      result = { ...result, response: readiness.response };
    }

    // Gemini 4 long decode: Cloud Code takes the token inside the envelope (request.continuationToken).
    const finalBody = result.transformedBody;
    if (!wantsGeminiLongDecode(this.provider, finalBody?.model || args.model, finalBody?.request?.generationConfig)) return result;
    const nextHop = async (continuationToken) =>
      (await super.execute({ ...args, body: { ...args.body, request: { ...args.body?.request, continuationToken } } })).response;
    return withGeminiLongDecode(result, { stream: args.stream, nextHop, signal: args.signal, log: args.log });
  }

  // An empty project id would earn a delayed, detail-free 429 from Google; fail fast with
  // an actionable error instead. A token refresh re-discovers the real id.
  beforeUpstreamFetch(transformedBody, { credentials }) {
    if (!transformedBody?.project) {
      return errorResponse(
        422,
        "Missing Google projectId for this Antigravity account: none was found on the connection or in the request. "
        + "Reconnect OAuth in Providers → Antigravity, or add the Project ID to the connection (the Google account "
        + "may also need onboarding, or may be required to bring its own GCP project)."
      );
    }
    // Answer an identical re-send locally when the upstream already refused it with 429,
    // instead of sending the same body to Google again.
    const active = getActiveAntigravityRefusal(this.refusalKey(transformedBody, credentials));
    return active ? buildAntigravityRefusalReplayResponse(active) : null;
  }

  // Cap how many upstream 429s one request may spend across ALL hosts. Once the budget is
  // gone the 429 goes back to the caller instead of being retried here.
  beforeUpstreamRetry(response, { body }) {
    if (response.status !== HTTP_STATUS.RATE_LIMITED) return true;
    const budget = getAntigravity429RequestBudget(body);
    budget.count += 1;
    return budget.count < budget.max;
  }

  // Remember the exact envelope the upstream refused, so the client re-sending the same
  // body is answered locally instead of reaching Google again.
  rememberRefusal(transformedBody, credentials, response) {
    rememberAntigravity429Refusal(
      this.refusalKey(transformedBody, credentials),
      this.parseRetryHeaders(response?.headers),
    );
  }

  refusalKey(transformedBody, credentials) {
    const accountId = credentials?.connectionId || credentials?.email || "unknown";
    return fingerprintAntigravityRequest(accountId, transformedBody);
  }

  // Parse Antigravity quota error to extract precise resetsAtMs from ErrorInfo/RetryInfo
  parseError(response, bodyText) {
    // Request-scoped (400): no account lock, no quota refresh, and combos move to their next model.
    if (isAntigravityPromptRejection(response.status, bodyText)) {
      return { status: HTTP_STATUS.BAD_REQUEST, message: ANTIGRAVITY_PROMPT_REJECTED_MESSAGE };
    }
    // A local replay of a refusal is a verdict on this request, not on the account.
    if (isAntigravityRefusalReplay(response.status, bodyText)) {
      let message = bodyText;
      try { message = JSON.parse(bodyText)?.error?.message || bodyText; } catch { /* keep raw text */ }
      return { status: HTTP_STATUS.BAD_REQUEST, message };
    }
    if ((response.status === 429 || response.status === 409) && bodyText) {
      try {
        const json = JSON.parse(bodyText);
        const err = json?.error;
        let resetsAtMs = null;
        const details = Array.isArray(err?.details) ? err.details : [];
        for (const d of details) {
          if (d?.metadata?.quotaResetTimeStamp) {
            const ms = new Date(d.metadata.quotaResetTimeStamp).getTime();
            if (!isNaN(ms) && ms > Date.now()) {
              resetsAtMs = ms;
              break;
            }
          }
          if (typeof d?.retryDelay === "string") {
            const sec = parseFloat(d.retryDelay);
            if (!isNaN(sec) && sec > 0) {
              const ms = Date.now() + Math.round(sec * 1000);
              if (ms > Date.now()) {
                resetsAtMs = ms;
                break;
              }
            }
          }
        }
        if (resetsAtMs) {
          return { status: response.status, message: err?.message || bodyText, resetsAtMs };
        }
      } catch { /* fall through to default */ }
    }
    return super.parseError(response, bodyText);
  }

  buildUrl(model, stream, urlIndex = 0) {
    const baseUrls = this.getBaseUrls();
    const baseUrl = baseUrls[urlIndex] || baseUrls[0];
    // Image generation MUST use non-streaming generateContent
    const forceNonStream = isImageModel(model);
    const action = (stream && !forceNonStream) ? "streamGenerateContent?alt=sse" : "generateContent";
    return `${baseUrl}/v1internal:${action}`;
  }

  // sessionId comes from transformRequest output; base.execute runs transformRequest before
  // buildHeaders, so we read it from instance state cached there (fallback: explicit arg).
  // The desktop client sends no Accept header at all — not even on SSE. The
  // transport rebuilds the wire set (Host, User-Agent, Content-Length,
  // Authorization, Content-Type, Accept-Encoding: gzip) from these values, so
  // anything added here only matters to callers that inspect the object.
  buildHeaders(credentials, _stream = true, _sessionId = null) {
    return {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${credentials.accessToken}`,
      "User-Agent": this.config.headers?.["User-Agent"] || ANTIGRAVITY_HEADERS["User-Agent"],
    };
  }

  transformRequest(model, body, stream, credentials) {
    // Never invent a project id: the request would leave with a project the account does
    // not own and Google answers with a delayed, detail-free 429. beforeUpstreamFetch
    // rejects an empty one with an actionable 422 instead.
    const credentialsProjectId = normalizeCloudCodeProjectId(credentials?.projectId) || "";
    // Native/MITM clients carry their own project; use it when the connection has none.
    const bodyProjectId = normalizeCloudCodeProjectId(body?.project) || "";
    const projectId = credentialsProjectId || bodyProjectId;

    // OpenAI clients may include stream_options even for non-streaming calls.
    // Google generateContent rejects that combination before processing the request.
    if (stream !== true) delete body.stream_options;

    // ─── Image generation: completely different request structure ───
    if (isImageModel(model)) {
      const imageConfig = parseImageConfig(model);
      // Strip model name suffixes for the actual API model name
      const cleanModel = model.replace(/-(\d+)x(\d+)$/, "");

      // Build simplified contents — keep text and inlineData (reference images), merge all user messages
      const contents = [];
      const srcContents = body.request?.contents || body.contents || [];
      for (const c of srcContents) {
        const imageParts = (c.parts || []).flatMap(p => {
          if (p.text !== undefined) return [{ text: p.text }];
          if (p.inlineData?.data) return [{ inlineData: p.inlineData }];
          return [];
        });
        if (imageParts.length > 0) {
          contents.push({ role: c.role || "user", parts: imageParts });
        }
      }

      const sessionId = resolveSessionId({
        headers: credentials?.rawHeaders,
        body,
        connectionId: credentials?.email || credentials?.connectionId,
        scope: "antigravity",
      });

      this._lastSessionId = sessionId;
      const request = {
        contents,
        generationConfig: stripGemini4SamplingParams({
          temperature: 1.0,
          topP: 0.95,
          topK: 40,
          maxOutputTokens: 8192,
          imageConfig,
        }, cleanModel),
        sessionId,
        // No tools, no systemInstruction, no safetySettings for image gen
      };

      // Generation endpoints require a scalar project ID.
      return {
        project: projectId,
        model: cleanModel,
        request,
      };
    }

    const rawSessionId = body.request?.sessionId || resolveSessionId({ headers: credentials?.rawHeaders, body, connectionId: credentials?.email || credentials?.connectionId, scope: "antigravity" });
    const sessionId = toNumericSessionId(rawSessionId) || rawSessionId;

    // ─── Standard (non-image) request ───
    // Fix contents for Claude models via Antigravity
    const rawContents = (body.request?.contents || []).map(c => {
      let role = c.role;
      // functionResponse must be role "user" for Claude models
      if (c.parts?.some(p => p.functionResponse)) {
        role = "user";
      }
      // Strip thought-only parts, keep thoughtSignature on functionCall parts (Gemini 3+ requires it)
      const parts = c.parts?.filter(p => {
        if (p.thought && !p.functionCall) return false;
        if (p.thoughtSignature && !p.functionCall && !p.text) return false;
        return true;
      });
      // Gemini 3+ rejects functionCall parts without thoughtSignature. Clients (Claude Code, IDE)
      // don't persist thoughtSignature in their history, so backfill from cache or default signature.
      // In parallel function calls, only the first call needs a signature; siblings stay unsigned.
      let firstFunctionCallSeen = false;
      const modifiedParts = parts?.map(p => {
        if (!p.functionCall) return p;
        const callId = p.functionCall.id;
        const cachedSig = callId ? getGeminiThoughtSignatureSync(callId, sessionId, body.model || model) : null;
        const callSig = p.thoughtSignature || cachedSig || (!firstFunctionCallSeen ? DEFAULT_THINKING_AG_SIGNATURE : undefined);
        firstFunctionCallSeen = true;
        if (callSig) {
          return { ...p, thoughtSignature: callSig };
        }
        if (p.thoughtSignature && !cachedSig) {
          // Unsigned sibling call
          const { thoughtSignature: _, ...rest } = p;
          return rest;
        }
        return p;
      });

      return {
        ...c,
        role,
        parts: modifiedParts || parts || [],
      };
    });
    const contents = normalizeGeminiContents(rawContents, model);
    // Claude on Vertex enforces Anthropic's tool protocol: a tool_result must follow its
    // tool_use immediately, so tool-result turns lead with the responses.
    const finalContents = /claude/i.test(body.model || model)
      ? normalizeClaudeToolResultTurns(contents)
      : contents;

    // Sanitize tool schemas and function names before sending to Antigravity.
    let tools = body.request?.tools;

    if (tools && tools.length > 0) {
      // Merge all functionDeclarations groups into one group while preserving non-function tool groups (e.g. googleSearch)
      const seenToolNames = new Set();
      const allDeclarations = [];
      const nonFunctionGroups = [];
      for (const group of tools) {
        if (Array.isArray(group.functionDeclarations)) {
          for (const fn of group.functionDeclarations) {
            const name = sanitizeFunctionName(fn.name);
            if (seenToolNames.has(name)) continue;
            seenToolNames.add(name);
            allDeclarations.push({
              ...fn,
              name,
              parameters: fn.parameters
                ? cleanJSONSchemaForAntigravity(structuredClone(fn.parameters))
                : { type: "object", properties: { reason: { type: "string", description: "Brief explanation" } }, required: ["reason"] }
            });
          }
        } else if (group && typeof group === "object" && Object.keys(group).length > 0) {
          nonFunctionGroups.push(group);
        }
      }
      tools = [
        ...(allDeclarations.length > 0 ? [{ functionDeclarations: allDeclarations }] : []),
        ...nonFunctionGroups,
      ];
    }

    // Strip tools/toolConfig (handled separately) and blacklisted fields that Google rejects
    const { tools: _originalTools, toolConfig: _originalToolConfig, ...requestWithoutTools } = body.request || {};
    stripBlacklisted(requestWithoutTools);
    
    // Rewrite competing-client branding in system prompts (Zed's Claude prompt, Codex, Cline,
    // DeepSeek Harness, MiniMax Code, Z.ai, OpenCode naming, ...) so Antigravity doesn't flag the
    // request with a 429 Quota Exhausted. See ANTIGRAVITY_PROMPT_REWRITES for the covered clients.
    if (requestWithoutTools.systemInstruction?.parts) {
      for (const part of requestWithoutTools.systemInstruction.parts) {
        if (typeof part.text !== "string") continue;
        part.text = applyAntigravityPromptRewrites(part.text);
      }
      // A rewrite can leave a part empty; Antigravity rejects empty system parts.
      requestWithoutTools.systemInstruction.parts = requestWithoutTools.systemInstruction.parts
        .filter(part => part && Object.keys(part).length > 0 && (typeof part.text !== "string" || part.text.trim()));
      if (requestWithoutTools.systemInstruction.parts.length === 0) {
        delete requestWithoutTools.systemInstruction;
      }
    }

    // The real client always opens the system prompt with the Antigravity identity.
    const systemParts = requestWithoutTools.systemInstruction?.parts;
    const hasAgIdentity = (systemParts || []).some(
      (part) => typeof part.text === "string" && part.text.includes("You are Antigravity")
    );
    if (!hasAgIdentity) {
      requestWithoutTools.systemInstruction = {
        ...(requestWithoutTools.systemInstruction || { role: GEMINI_ROLE.USER }),
        parts: [{ text: ANTIGRAVITY_DEFAULT_SYSTEM }, ...(systemParts || [])]
      };
    }

    const generationConfig = { ...(requestWithoutTools.generationConfig || {}) };
    stripGemini4SamplingParams(generationConfig, body.model || model);
    if (/claude/i.test(body.model || model) && generationConfig.thinkingConfig) {
      delete generationConfig.temperature;
    }
    // Long-decode models (Hydrogen accepts up to 1M live) keep the client's budget; others stay capped.
    const outputCap = supportsGeminiLongDecode(this.provider, body.model || model)
      ? GEMINI_LONG_DECODE_MAX_OUTPUT
      : MAX_ANTIGRAVITY_OUTPUT_TOKENS;
    if (generationConfig.maxOutputTokens > outputCap) {
      generationConfig.maxOutputTokens = outputCap;
    }

    const effectiveToolConfig = _originalToolConfig || (tools?.length > 0 ? { functionCallingConfig: { mode: "VALIDATED" } } : undefined);
    const transformedRequest = {
      ...requestWithoutTools,
      generationConfig,
      ...(finalContents && { contents: finalContents }),
      ...(tools && { tools }),
      sessionId,
      safetySettings: undefined,
      ...(effectiveToolConfig && { toolConfig: effectiveToolConfig })
    };

    // Strip blacklisted thinking fields from top-level body (set by thinkingUnified.js at root, not body.request)
    stripBlacklisted(body);

    this._lastSessionId = transformedRequest.sessionId; // cached for buildHeaders (base.execute order)

    // Generation endpoints take a scalar project ID even when loadCodeAssist
    // returns project metadata as an object.
    return {
      project: projectId,
      model: body.model || model,
      request: transformedRequest,
    };
  }

  // Python json.dumps formatting, matching what the ACP agent puts on the wire.
  serializeBody(body) {
    return stringifyPythonJson(body);
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    if (!credentials.refreshToken) return null;
    const result = await requestAntigravityTokenRefresh(credentials.refreshToken, proxyOptions);
    if (result.error) return result.error === "refresh_unavailable" ? null : result;
    log?.info?.("TOKEN", "Antigravity refreshed");
    return { ...result, projectId: credentials.projectId };
  }

  generateSessionId() {
    return crypto.randomUUID() + Date.now().toString();
  }

  parseRetryHeaders(headers) {
    if (!headers?.get) return null;

    const retryAfter = headers.get('retry-after');
    if (retryAfter) {
      const seconds = parseInt(retryAfter, 10);
      if (!isNaN(seconds) && seconds > 0) return seconds * 1000;

      const date = new Date(retryAfter);
      if (!isNaN(date.getTime())) {
        const diff = date.getTime() - Date.now();
        return diff > 0 ? diff : null;
      }
    }

    const resetAfter = headers.get('x-ratelimit-reset-after');
    if (resetAfter) {
      const seconds = parseInt(resetAfter, 10);
      if (!isNaN(seconds) && seconds > 0) return seconds * 1000;
    }

    const resetTimestamp = headers.get('x-ratelimit-reset');
    if (resetTimestamp) {
      const ts = parseInt(resetTimestamp, 10) * 1000;
      const diff = ts - Date.now();
      return diff > 0 ? diff : null;
    }

    return null;
  }

  // Parse retry time from Antigravity error message body
  // Format: "Your quota will reset after 2h7m23s" or "1h30m" or "45m" or "30s"
  parseRetryFromErrorMessage(errorMessage) {
    if (!errorMessage || typeof errorMessage !== "string") return null;

    const match = errorMessage.match(/reset after (\d+h)?(\d+m)?(\d+s)?/i);
    if (!match) return null;

    let totalMs = 0;
    if (match[1]) totalMs += parseInt(match[1]) * 3600 * 1000; // hours
    if (match[2]) totalMs += parseInt(match[2]) * 60 * 1000; // minutes
    if (match[3]) totalMs += parseInt(match[3]) * 1000; // seconds

    return totalMs > 0 ? totalMs : null;
  }

  extractErrorMessage(errorJson, bodyText = "") {
    return [
      errorJson?.error?.message,
      errorJson?.message,
      errorJson?.error,
      bodyText,
    ].filter(Boolean).map(v => typeof v === "string" ? v : JSON.stringify(v)).join("\n");
  }

  isTransientAntigravityError(status, message) {
    if (status === HTTP_STATUS.RATE_LIMITED) return true;
    if (ANTIGRAVITY_TRANSIENT_STATUSES.has(status)) return true;
    return ANTIGRAVITY_TRANSIENT_ERROR_PATTERNS.some(pattern => pattern.test(message || ""));
  }

  // Hook called by BaseExecutor.tryRetry: derive delay from Retry-After (header → body),
  // cap at MAX_RETRY_AFTER_MS, else retry transient Antigravity failures with backoff.
  // Return false to veto (fallback URL / final error).
  async computeRetryDelay(response, attempt) {
    let bodyText = "";
    let errorJson = null;
    let retryMs = this.parseRetryHeaders(response.headers);

    try {
      bodyText = await readBodyOnce(response);
      errorJson = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      // ignore parse errors → fall through to status/message based retry
    }

    // The same body is refused the same way every time — retries only add backoff delay.
    if (isAntigravityPromptRejection(response.status, bodyText)) return false;

    const errorMessage = this.extractErrorMessage(errorJson, bodyText);

    if (!retryMs) {
      retryMs = this.parseRetryFromErrorMessage(errorMessage);
    }
    if (retryMs) return retryMs <= MAX_RETRY_AFTER_MS ? retryMs : false;

    if (!this.isTransientAntigravityError(response.status, errorMessage)) return false;

    const cap = response.status === HTTP_STATUS.RATE_LIMITED
      ? MAX_RETRY_AFTER_MS
      : ANTIGRAVITY_TRANSIENT_RETRY_MAX_MS;
    return Math.min(1000 * (2 ** attempt), cap); // exponential backoff
  }
}

export default AntigravityExecutor;
