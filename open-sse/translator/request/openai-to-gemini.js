import { register } from "../index.js";
import { FORMATS } from "../formats.js";
import { DEFAULT_THINKING_AG_SIGNATURE, DEFAULT_THINKING_GEMINI_CLI_SIGNATURE } from "../../config/defaultThinkingSignature.js";
import { openaiResponsesToOpenAIRequest } from "./openai-responses.js";
import { getGeminiThoughtSignatureSync } from "../../services/thoughtSignatureStore.js";
import {
  DEFAULT_SAFETY_SETTINGS,
  convertOpenAIContentToParts,
  extractTextContent,
  tryParseJSON,
  generateRequestId,
  generateSessionId,
  generateProjectId,
  cleanJSONSchemaForAntigravity,
  normalizeGeminiContents,
  buildGeminiToolConfig,
} from "../formats/gemini.js";
import { deriveSessionId, toNumericSessionId } from "../../utils/sessionManager.js";
import { ROLE, GEMINI_ROLE, OPENAI_BLOCK } from "../schema/index.js";
import { isGemini4Model } from "../../providers/capabilities.js";

// Sanitize function names for Gemini API.
// Gemini requires: starts with [a-zA-Z_], followed by [a-zA-Z0-9_.:\-], max 64 chars.
// Replace any invalid character with '_' and truncate to 64.
function sanitizeGeminiFunctionName(name) {
  if (!name) return "_unknown";
  // Replace any char not in [a-zA-Z0-9_.:\-] with '_'
  let sanitized = name.replace(/[^a-zA-Z0-9_.:\-]/g, "_");
  // First char must be letter or underscore
  if (!/^[a-zA-Z_]/.test(sanitized)) {
    sanitized = "_" + sanitized;
  }
  // Truncate to 64 chars
  return sanitized.substring(0, 64);
}

/**
 * Rewrites duplicate tool_call_ids so every emitted functionCall id is unique.
 *
 * Gemini validates functionCall id uniqueness across the WHOLE history and
 * answers 400 INVALID_ARGUMENT otherwise, but an OpenAI tool_call_id is only
 * unique within its own assistant turn — a long agent session can replay the
 * same id in a later turn (#4532).
 *
 * Uniqueness is per OCCURRENCE, not per id: two different calls that share an id
 * must end up with different emitted ids, so the mapping is consumed in
 * document order rather than memoized by id. Each call site calls next() once
 * per emitted functionCall, and keeps the returned value so the matching
 * functionResponse reuses it.
 *
 * Ids that were already unique are passed through untouched, so a valid
 * conversation is byte-identical to before.
 */
function createToolCallIdUniquifier() {
  const used = new Set();
  return {
    next(id) {
      if (!id) return id;
      if (!used.has(id)) {
        used.add(id);
        return id;
      }
      let n = 2;
      let candidate = `${id}-${n}`;
      // An id may already end in "-2"; keep counting rather than collide again.
      while (used.has(candidate)) candidate = `${id}-${n++}`;
      used.add(candidate);
      return candidate;
    },
  };
}

// Core: Convert OpenAI request to Gemini format (base for all variants)
function openaiToGeminiBase(model, body, stream, signature = DEFAULT_THINKING_AG_SIGNATURE, sessionId = null, opts = {}) {
  // Handle Responses-shaped body arriving on /v1/chat/completions (e.g. Cursor CLI)
  if (Array.isArray(body?.input) && !body?.messages) {
    body = openaiResponsesToOpenAIRequest(model, body, stream, null);
  }

  const isClaude = !!opts.isClaude || isClaudeModel(model);
  const provider = opts.provider || (opts.isAntigravity ? "antigravity" : "gemini");
  const result = {
    model: model,
    contents: [],
    generationConfig: {},
    safetySettings: DEFAULT_SAFETY_SETTINGS
  };

  // Generation config — Gemini 4 removed the sampling params, forwarding them fails the request
  const allowSampling = !isGemini4Model(model);
  if (allowSampling && body.temperature !== undefined) {
    result.generationConfig.temperature = body.temperature;
  }
  if (allowSampling && body.top_p !== undefined) {
    result.generationConfig.topP = body.top_p;
  }
  if (allowSampling && body.top_k !== undefined) {
    result.generationConfig.topK = body.top_k;
  }
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (maxTokens !== undefined) {
    result.generationConfig.maxOutputTokens = maxTokens;
  }
  if (body.stop !== undefined) {
    const stops = typeof body.stop === "string"
      ? (body.stop ? [body.stop] : [])
      : (Array.isArray(body.stop) ? body.stop.filter(s => typeof s === "string" && s.length > 0) : []);
    if (stops.length > 0) {
      result.generationConfig.stopSequences = stops;
    }
  }
  if (allowSampling && !isClaude) {
    if (body.seed !== undefined) result.generationConfig.seed = body.seed;
    if (body.presence_penalty !== undefined) result.generationConfig.presencePenalty = body.presence_penalty;
    if (body.frequency_penalty !== undefined) result.generationConfig.frequencyPenalty = body.frequency_penalty;
    if (body.n !== undefined && Number.isInteger(body.n) && body.n > 0) {
      result.generationConfig.candidateCount = body.n;
    }
  }

  // Structured output: OpenAI response_format -> Gemini responseMimeType/responseSchema
  // (or system-instruction JSON guidance for Claude-on-AG, which rejects responseSchema).
  const responseFormat = body.response_format;
  const extraSystemTexts = [];
  if (responseFormat?.type === "json_schema" && responseFormat.json_schema?.schema) {
    if (isClaude) {
      extraSystemTexts.push(
        `You must respond with valid JSON that strictly follows this JSON schema:\n\`\`\`json\n${JSON.stringify(responseFormat.json_schema.schema, null, 2)}\n\`\`\`\nRespond ONLY with the JSON object, no other text.`
      );
    } else {
      result.generationConfig.responseMimeType = "application/json";
      result.generationConfig.responseSchema = cleanJSONSchemaForAntigravity(
        structuredClone(responseFormat.json_schema.schema),
        { toolPlaceholders: false },
      );
    }
  } else if (responseFormat?.type === "json_object") {
    if (isClaude) {
      extraSystemTexts.push("You must respond with valid JSON. Respond ONLY with a JSON object, no other text.");
    } else {
      result.generationConfig.responseMimeType = "application/json";
    }
  }

  // Build tool_call_id -> name map
  const tcID2Name = {};
  if (body.messages && Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (msg.role === ROLE.ASSISTANT && msg.tool_calls) {
        for (const tc of msg.tool_calls) {
          if (tc.type === OPENAI_BLOCK.FUNCTION && tc.id && tc.function?.name) {
            tcID2Name[tc.id] = tc.function.name;
          }
        }
      }
    }
  }

  // Build tool responses cache, queued per id rather than a single value (#4273)
  const toolResponses = {};
  if (body.messages && Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (msg.role === ROLE.TOOL && msg.tool_call_id) {
        (toolResponses[msg.tool_call_id] ||= []).push({
          content: msg.content,
          isError: msg.is_error === true,
        });
      }
    }
  }
  const toolResponseCursor = {};

  // Gemini validates that functionCall ids are unique across the WHOLE history (#4532).
  const toolCallIdUniquifier = createToolCallIdUniquifier();

  // Convert messages
  if (body.messages && Array.isArray(body.messages)) {
    const hasConversationTurns = body.messages.some(
      (m) => m.role !== ROLE.SYSTEM && m.role !== ROLE.DEVELOPER
    );
    const appendSystemText = (text) => {
      if (!text) return;
      if (!result.systemInstruction) {
        result.systemInstruction = { role: GEMINI_ROLE.USER, parts: [] };
      }
      result.systemInstruction.parts.push({ text });
    };

    for (let i = 0; i < body.messages.length; i++) {
      const msg = body.messages[i];
      const role = msg.role;
      const content = msg.content;
      const isSystemRole = role === ROLE.SYSTEM || role === ROLE.DEVELOPER;

      if (isSystemRole && hasConversationTurns) {
        const text = typeof content === "string" ? content : extractTextContent(content, "\n");
        appendSystemText(text);
      } else if (role === ROLE.USER || (isSystemRole && !hasConversationTurns)) {
        const parts = convertOpenAIContentToParts(content);
        if (parts.length > 0) {
          result.contents.push({ role: GEMINI_ROLE.USER, parts });
        }
      } else if (role === ROLE.ASSISTANT) {
        const parts = [];

        // Thinking/reasoning → thought part with signature
        if (msg.reasoning_content) {
          parts.push({
            thought: true,
            text: msg.reasoning_content
          });
          parts.push({
            thoughtSignature: signature,
            text: ""
          });
        }

        if (content) {
          const text = typeof content === "string" ? content : extractTextContent(content);
          if (text) {
            parts.push({ text });
          }
        }

        if (msg.tool_calls && Array.isArray(msg.tool_calls)) {
          const turnIdToName = {};
          for (const tc of msg.tool_calls) {
            if (tc.type === OPENAI_BLOCK.FUNCTION && tc.id && tc.function?.name) {
              turnIdToName[tc.id] = tc.function.name;
            }
          }

          const toolCallIds = [];
          let firstFunctionCallSeen = false;
          for (const tc of msg.tool_calls) {
            if (tc.type !== OPENAI_BLOCK.FUNCTION) continue;

            const args = tryParseJSON(tc.function?.arguments || "{}");
            const cachedSig = tc.id ? getGeminiThoughtSignatureSync(tc.id, sessionId, model) : null;
            // First call gets cached signature or fallback; sibling calls remain unsigned if no cached sig
            const callSig = cachedSig || (!firstFunctionCallSeen ? signature : undefined);
            firstFunctionCallSeen = true;

            const emitId = toolCallIdUniquifier.next(tc.id);

            const part = {
              functionCall: {
                id: emitId,
                name: sanitizeGeminiFunctionName(tc.function.name),
                args: args
              }
            };
            if (callSig) {
              part.thoughtSignature = callSig;
            }
            parts.push(part);
            toolCallIds.push({ origId: tc.id, emitId, name: tc.function?.name });
          }

          if (parts.length > 0) {
            result.contents.push({ role: GEMINI_ROLE.MODEL, parts });
          }

          // Check if there are actual tool responses in the next messages
          const isIntermediate = i < body.messages.length - 1;
          const hasActualResponses = toolCallIds.some(
            ({ origId }) => (toolResponseCursor[origId] || 0) < (toolResponses[origId]?.length ?? 0)
          );

          if (hasActualResponses || isIntermediate) {
            const toolParts = [];
            const extraMediaParts = [];
            for (const { origId, emitId, name: callName } of toolCallIds) {
              const queue = toolResponses[origId];
              const cursor = toolResponseCursor[origId] || 0;
              let respEntry;
              if (queue && cursor < queue.length) {
                respEntry = queue[cursor];
                toolResponseCursor[origId] = cursor + 1;
              } else {
                respEntry = { content: "", isError: false };
              }

              let name = callName || turnIdToName[origId] || tcID2Name[origId];
              if (!name) {
                const idParts = String(origId).split("-");
                if (idParts.length > 2) {
                  name = idParts.slice(0, -2).join("-");
                } else {
                  name = origId;
                }
              }

              let respText = respEntry.content;
              if (Array.isArray(respEntry.content)) {
                respText = extractTextContent(respEntry.content, "\n");
                const media = convertOpenAIContentToParts(
                  respEntry.content.filter(p => p && p.type !== OPENAI_BLOCK.TEXT)
                );
                if (media.length > 0) extraMediaParts.push(...media);
              }

              const parsedResp = tryParseJSON(respText);
              const value = parsedResp !== null ? parsedResp : respText;
              const responseObj = respEntry.isError ? { error: value } : { result: value };

              toolParts.push({
                functionResponse: {
                  id: emitId,
                  name: sanitizeGeminiFunctionName(name),
                  response: responseObj
                }
              });
            }
            if (extraMediaParts.length > 0) {
              toolParts.push(...extraMediaParts);
            }
            if (toolParts.length > 0) {
              result.contents.push({ role: GEMINI_ROLE.USER, parts: toolParts });
            }
          }
        } else if (parts.length > 0) {
          result.contents.push({ role: GEMINI_ROLE.MODEL, parts });
        }
      }
    }

    for (const extraText of extraSystemTexts) {
      appendSystemText(extraText);
    }
  } else if (extraSystemTexts.length > 0) {
    result.systemInstruction = {
      role: GEMINI_ROLE.USER,
      parts: extraSystemTexts.map(text => ({ text }))
    };
  }

  // Convert tools & track sanitized -> original name reverse map
  const toolNameMap = new Map();
  if (body.tools && Array.isArray(body.tools) && body.tools.length > 0) {
    const functionDeclarations = [];
    for (const t of body.tools) {
      let rawName;
      let description = "";
      let rawParams;
      if (t.name && t.input_schema) {
        rawName = t.name;
        description = t.description || "";
        rawParams = t.input_schema;
      } else if (t.type === OPENAI_BLOCK.FUNCTION && t.function) {
        rawName = t.function.name;
        description = t.function.description || "";
        rawParams = t.function.parameters;
      }
      if (!rawName) continue;
      const sanitizedName = sanitizeGeminiFunctionName(rawName);
      if (sanitizedName !== rawName) {
        toolNameMap.set(sanitizedName, rawName);
      }
      const cleanedSchema = cleanJSONSchemaForAntigravity(structuredClone(rawParams || { type: "object", properties: {} }));
      functionDeclarations.push({
        name: sanitizedName,
        description,
        parameters: cleanedSchema
      });
    }

    if (functionDeclarations.length > 0) {
      result.tools = [{ functionDeclarations }];
    }
  }
  if (toolNameMap.size > 0) {
    result._toolNameMap = toolNameMap;
  }

  if (result.tools?.length > 0 && (body.tool_choice !== undefined || opts.isAntigravity || opts.isGeminiCLI)) {
    result.toolConfig = buildGeminiToolConfig(body.tool_choice, model, provider, sanitizeGeminiFunctionName);
  }

  result.contents = normalizeGeminiContents(result.contents, model);
  return result;
}

// OpenAI -> Gemini (standard API)
export function openaiToGeminiRequest(model, body, stream, credentials = null) {
  return openaiToGeminiBase(model, body, stream, DEFAULT_THINKING_AG_SIGNATURE, credentials?._clientSessionId);
}

// OpenAI -> Gemini CLI (Cloud Code Assist)
export function openaiToGeminiCLIRequest(model, body, stream, credentials = null) {
  const gemini = openaiToGeminiBase(model, body, stream, DEFAULT_THINKING_GEMINI_CLI_SIGNATURE, credentials?._clientSessionId);
  // Thinking is normalized centrally by applyThinking (thinkingUnified.js) after translation.

  // Clean schema for tools
  if (gemini.tools?.[0]?.functionDeclarations) {
    for (const fn of gemini.tools[0].functionDeclarations) {
      if (fn.parameters) {
        const cleanedSchema = cleanJSONSchemaForAntigravity(fn.parameters);
        fn.parameters = cleanedSchema;
        // if (isClaude) {
        //   fn.parameters = cleanedSchema;
        // } else {
        //   fn.parametersJsonSchema = cleanedSchema;
        //   delete fn.parameters;
        // }
      }
    }
  }

  return gemini;
}

// Wrap Gemini CLI format in Cloud Code wrapper
function wrapInCloudCodeEnvelope(model, geminiCLI, credentials = null, isAntigravity = false) {
  // Antigravity must never carry a made-up project: the executor rejects an empty one with
  // an actionable 422 instead of letting Google answer with a delayed 429.
  const projectId = credentials?.projectId || (isAntigravity ? "" : generateProjectId());

  // The Antigravity ACP envelope carries no userAgent/requestId markers; only
  // the Gemini CLI envelope needs them.
  const envelope = {
    project: projectId,
    model: model,
    ...(isAntigravity ? {} : { userAgent: "gemini-cli", requestId: generateRequestId() }),
    request: {
      sessionId: toNumericSessionId(credentials?._clientSessionId) || (isAntigravity ? deriveSessionId(credentials?.email || credentials?.connectionId) : generateSessionId()),
      contents: geminiCLI.contents,
      systemInstruction: geminiCLI.systemInstruction,
      generationConfig: geminiCLI.generationConfig,
      tools: geminiCLI.tools,
    }
  };

  // Antigravity specific fields.
  // NOTE: the ACP client sends no requestType marker on the agent (chat) path;
  // adding one triggers a detail-free 429 RESOURCE_EXHAUSTED even with quota.
  if (!isAntigravity) {
    // Keep safetySettings for Gemini CLI
    envelope.request.safetySettings = geminiCLI.safetySettings;
  }

  if (geminiCLI.tools?.length > 0) {
    envelope.request.toolConfig = geminiCLI.toolConfig || {
      functionCallingConfig: { mode: "VALIDATED" }
    };
  }

  if (geminiCLI._toolNameMap?.size) {
    envelope._toolNameMap = geminiCLI._toolNameMap;
  }

  return envelope;
}

// Detect if model should use Claude backend in Antigravity
// Claude models have specific ID patterns — more reliable than caps at routing level
function isClaudeModel(model) {
  return model.toLowerCase().includes("claude");
}

// OpenAI -> Antigravity (Sandbox Cloud Code with wrapper)
export function openaiToAntigravityRequest(model, body, stream, credentials = null) {
  const isClaude = isClaudeModel(model);
  const sig = isClaude ? DEFAULT_THINKING_AG_SIGNATURE : DEFAULT_THINKING_GEMINI_CLI_SIGNATURE;
  const gemini = openaiToGeminiBase(model, body, stream, sig, credentials?._clientSessionId, {
    isAntigravity: true,
    isClaude,
    provider: "antigravity",
  });
  return wrapInCloudCodeEnvelope(model, gemini, credentials, true);
}

// Register
register(FORMATS.OPENAI, FORMATS.GEMINI, openaiToGeminiRequest, null);
register(FORMATS.OPENAI, FORMATS.GEMINI_CLI, (model, body, stream, credentials) => wrapInCloudCodeEnvelope(model, openaiToGeminiCLIRequest(model, body, stream), credentials), null);
register(FORMATS.OPENAI, FORMATS.ANTIGRAVITY, openaiToAntigravityRequest, null);
