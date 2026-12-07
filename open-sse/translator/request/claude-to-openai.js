import { register } from "../index.js";
import { FORMATS } from "../formats.js";
import { adjustMaxTokens } from "../formats/maxTokens.js";
import { encodeDataUri } from "../concerns/image.js";
import { ROLE, OPENAI_BLOCK, CLAUDE_BLOCK, OPENAI_SERVICE_TIERS, CLAUDE_TO_OPENAI_SERVICE_TIER } from "../schema/index.js";
import { collapseTextParts, stripAnthropicBillingHeader } from "../concerns/message.js";
import { chatStrictFrom } from "../concerns/toolStrict.js";

// Convert Claude request to OpenAI format
export function claudeToOpenAIRequest(model, body, stream, credentials, opts = {}) {
  const result = {
    model: model,
    messages: [],
    stream: stream
  };

  // Max tokens: preserve explicit value without clamping/inflating on the pivot
  if (body.max_tokens !== undefined) {
    result.max_tokens = body.max_tokens;
  }

  // Sampling & stop sequences
  if (body.temperature !== undefined) {
    result.temperature = body.temperature;
  }
  if (body.top_p !== undefined) {
    result.top_p = body.top_p;
  }
  if (body.top_k !== undefined) {
    result.top_k = body.top_k;
  }
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    result.stop = body.stop_sequences;
  }

  // Structured output: Claude output_config.format -> OpenAI response_format
  if (body.output_config?.format?.type === "json_schema" && body.output_config.format.schema) {
    result.response_format = {
      type: "json_schema",
      json_schema: {
        name: "response",
        schema: body.output_config.format.schema,
        strict: true,
      },
    };
  }

  // System message
  if (body.system) {
    let systemContent = Array.isArray(body.system)
      ? body.system.map(s => stripAnthropicBillingHeader(s.text || "")).filter(Boolean).join("\n")
      : stripAnthropicBillingHeader(body.system);

    if (opts.preserveCacheControl && Array.isArray(body.system) && body.system.some(s => s.cache_control)) {
      const systemParts = [];
      for (const block of body.system) {
        const text = stripAnthropicBillingHeader(block.text || "");
        if (text) {
          systemParts.push({ type: OPENAI_BLOCK.TEXT, text,
            ...(block.cache_control ? { cache_control: block.cache_control } : {}),
          });
        } else if (block.cache_control && systemParts.length) {
          // Removing a billing-only block must not remove its prefix cache boundary.
          systemParts[systemParts.length - 1].cache_control = block.cache_control;
        }
      }
      systemContent = systemParts.some(s => s.cache_control)
        ? systemParts : systemParts.map(s => s.text).join("\n");
    }
    
    if (Array.isArray(systemContent) ? systemContent.length > 0 : systemContent) {
      result.messages.push({
        role: ROLE.SYSTEM,
        content: systemContent
      });
    }
  }

  // Convert messages
  if (body.messages && Array.isArray(body.messages)) {
    for (let i = 0; i < body.messages.length; i++) {
      const msg = body.messages[i];
      const converted = convertClaudeMessage(msg, opts);
      if (converted) {
        // Handle array of messages (multiple tool results)
        if (Array.isArray(converted)) {
          result.messages.push(...converted);
        } else {
          result.messages.push(converted);
        }
      }
    }
  }

  // Fix missing tool responses - OpenAI requires every tool_call to have a response.
  // Local variant: scans contiguous tool replies + inserts "[No response received]"
  // (distinct from the global immediate-next check in concerns/toolCall, runs on the openai leg).
  fixMissingToolResponsesOpenAI(result.messages);

  // Tools (skip Anthropic built-in server tools lacking input_schema, e.g. web_search_20250305)
  if (body.tools && Array.isArray(body.tools)) {
    const fnTools = body.tools
      .filter(tool => tool && (tool.input_schema || !tool.type || tool.type === "custom" || tool.type === "function"))
      .map(tool => ({
        type: OPENAI_BLOCK.FUNCTION,
        function: {
          name: tool.name,
          description: String(tool.description || ""),
          parameters: tool.input_schema || { type: "object", properties: {} },
          ...chatStrictFrom(tool)
        }
      }));
    if (fnTools.length > 0) result.tools = fnTools;
  }

  // Tool choice
  if (body.tool_choice) {
    result.tool_choice = convertToolChoice(body.tool_choice);
    if (body.tool_choice?.disable_parallel_tool_use === true) {
      result.parallel_tool_calls = false;
    }
  }

  if (body.reasoning_effort !== undefined) {
    result.reasoning_effort = body.reasoning_effort;
  } else if (body.output_config?.effort !== undefined) {
    result.reasoning_effort = body.output_config.effort;
  } else if (body.reasoning?.effort !== undefined) {
    result.reasoning_effort = body.reasoning.effort;
  }

  if (body.reasoning !== undefined) {
    result.reasoning = body.reasoning;
  }

  // Keep the tier across the OpenAI pivot: Codex Fast mode injects "priority"
  // before translation, so dropping it here downgraded every /v1/messages request.
  if (typeof body.service_tier === "string") {
    const tier = CLAUDE_TO_OPENAI_SERVICE_TIER[body.service_tier] || body.service_tier;
    if (OPENAI_SERVICE_TIERS.includes(tier)) result.service_tier = tier;
  }

  return result;
}

// Fix missing tool responses - add empty responses for tool_calls without responses
function fixMissingToolResponsesOpenAI(messages) {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === ROLE.ASSISTANT && msg.tool_calls && msg.tool_calls.length > 0) {
      const toolCallIds = msg.tool_calls.map(tc => tc.id);
      
      // Collect all tool response IDs that IMMEDIATELY follow this assistant message
      const respondedIds = new Set();
      let insertPosition = i + 1;
      for (let j = i + 1; j < messages.length; j++) {
        const nextMsg = messages[j];
        if (nextMsg.role === ROLE.TOOL && nextMsg.tool_call_id) {
          respondedIds.add(nextMsg.tool_call_id);
          insertPosition = j + 1;
        } else {
          break;
        }
      }
      
      // Find missing responses and insert them
      const missingIds = toolCallIds.filter(id => !respondedIds.has(id));
      
      if (missingIds.length > 0) {
        const missingResponses = missingIds.map(id => ({
          role: ROLE.TOOL,
          tool_call_id: id,
          content: "[No response received]"
        }));
        messages.splice(insertPosition, 0, ...missingResponses);
        i = insertPosition + missingResponses.length - 1;
      }
    }
  }
}

// Wrap mid-conversation system text so it ends as a user turn (avoids Anthropic prefill 400).
// Uses <instructions> tags that Claude models treat as authoritative directives.
function systemReminderText(content) {
  const parts = Array.isArray(content)
    ? content.filter(c => c?.type === CLAUDE_BLOCK.TEXT).map(c => c.text || "")
    : [typeof content === "string" ? content : ""];
  const text = parts.filter(Boolean).join("\n");
  if (!text.trim()) return "";
  return `<instructions>\n${text}\n</instructions>`;
}

// Convert single Claude message - returns single message or array of messages
function convertClaudeMessage(msg, opts = {}) {
  // Some clients send content as a single block object; normalize to the
  // one-element array every branch below (the system-reminder fold included)
  // expects. Must run BEFORE the role branch: systemReminderText only reads
  // arrays and strings, so a bare-object system turn was dropped outright.
  if (msg.content && typeof msg.content === "object" && !Array.isArray(msg.content)) {
    msg.content = [msg.content];
  }
  // Mid-conversation system message -> user (per Anthropic placement rules)
  if (msg.role === ROLE.SYSTEM) {
    const text = systemReminderText(msg.content);
    return text ? { role: ROLE.USER, content: text } : null;
  }

  const role = msg.role === ROLE.USER || msg.role === ROLE.TOOL ? ROLE.USER : ROLE.ASSISTANT;
  
  // Simple string content
  if (typeof msg.content === "string") {
    return { role, content: msg.content };
  }

  // Array content
  if (Array.isArray(msg.content)) {
    const parts = [];
    const toolCalls = [];
    const toolResults = [];

    for (const block of msg.content) {
      switch (block.type) {
        case CLAUDE_BLOCK.TEXT:
          parts.push({ type: OPENAI_BLOCK.TEXT, text: block.text,
            ...(opts.preserveCacheControl && block.cache_control ? { cache_control: block.cache_control } : {}),
          });
          break;

        case CLAUDE_BLOCK.IMAGE:
          if (block.source?.type === "base64") {
            parts.push({
              type: OPENAI_BLOCK.IMAGE_URL,
              image_url: {
                url: encodeDataUri(block.source.media_type, block.source.data)
              }
            });
          } else if (block.source?.type === "url" && block.source.url) {
            parts.push({
              type: OPENAI_BLOCK.IMAGE_URL,
              image_url: { url: block.source.url }
            });
          }
          break;

        case CLAUDE_BLOCK.DOCUMENT:
          if (block.source?.type === "base64" && block.source.data) {
            parts.push({
              type: OPENAI_BLOCK.FILE,
              file: {
                file_data: encodeDataUri(block.source.media_type || "application/pdf", block.source.data)
              }
            });
          } else if (block.source?.type === "text" && typeof block.source.data === "string") {
            parts.push({ type: OPENAI_BLOCK.TEXT, text: block.source.data });
          } else if (block.source?.type === "url" && block.source.url) {
            parts.push({
              type: OPENAI_BLOCK.FILE,
              file: { file_url: block.source.url }
            });
          }
          break;

        case CLAUDE_BLOCK.TOOL_USE:
          toolCalls.push({
            id: block.id,
            type: OPENAI_BLOCK.FUNCTION,
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input || {})
            }
          });
          break;

        case CLAUDE_BLOCK.TOOL_RESULT: {
          let resultContent = "";
          const resultImages = [];
          const resultFiles = [];
          if (typeof block.content === "string") {
            resultContent = block.content;
          } else if (Array.isArray(block.content)) {
            const texts = [];
            for (const c of block.content) {
              if (c?.type === CLAUDE_BLOCK.TEXT && typeof c.text === "string") {
                texts.push(c.text);
              } else if (c?.type === CLAUDE_BLOCK.IMAGE && c.source?.type === "base64") {
                resultImages.push({
                  type: OPENAI_BLOCK.IMAGE_URL,
                  image_url: { url: encodeDataUri(c.source.media_type, c.source.data) }
                });
              } else if (c?.type === CLAUDE_BLOCK.IMAGE && c.source?.type === "url" && c.source.url) {
                resultImages.push({
                  type: OPENAI_BLOCK.IMAGE_URL,
                  image_url: { url: c.source.url }
                });
              } else if (c?.type === CLAUDE_BLOCK.DOCUMENT) {
                if (c.source?.type === "text" && typeof c.source.data === "string") {
                  texts.push(c.source.data);
                } else if (c.source?.type === "base64" && c.source.data) {
                  resultFiles.push({
                    type: OPENAI_BLOCK.FILE,
                    file: { file_data: encodeDataUri(c.source.media_type || "application/pdf", c.source.data) }
                  });
                } else if (c.source?.type === "url" && c.source.url) {
                  resultFiles.push({
                    type: OPENAI_BLOCK.FILE,
                    file: { file_url: c.source.url }
                  });
                }
              }
            }
            resultContent = texts.join("\n")
              || (resultImages.length || resultFiles.length ? "" : JSON.stringify(block.content));
          } else if (block.content) {
            resultContent = JSON.stringify(block.content);
          }

          toolResults.push({
            role: ROLE.TOOL,
            tool_call_id: block.tool_use_id,
            content: resultContent,
            ...(block.is_error === true ? { is_error: true } : {}),
          });
          // The OpenAI tool role is text-only, so a screenshot or any other image/file a
          // tool returned would otherwise vanish. Hand it to the model in the user
          // turn that follows the tool messages, tagged with the call it came from.
          if (resultImages.length || resultFiles.length) {
            parts.push({ type: OPENAI_BLOCK.TEXT, text: `[Image from tool result ${block.tool_use_id}]` });
            parts.push(...resultImages, ...resultFiles);
          }
          break;
        }
      }
    }

    // If has tool results, return array of tool messages
    if (toolResults.length > 0) {
      if (parts.length > 0) {
        return [...toolResults, { role: ROLE.USER, content: collapseTextParts(parts, opts) }];
      }
      return toolResults;
    }

    // If has tool calls, return assistant message with tool_calls
    if (toolCalls.length > 0) {
      const result = { role: ROLE.ASSISTANT };
      if (parts.length > 0) {
        result.content = collapseTextParts(parts, opts);
      }
      result.tool_calls = toolCalls;
      return result;
    }

    // Return content
    if (parts.length > 0) {
      return {
        role,
        content: collapseTextParts(parts, opts)
      };
    }
    
    // Empty content array
    if (msg.content.length === 0) {
      return { role, content: "" };
    }
  }

  return null;
}

// Convert tool choice
function convertToolChoice(choice) {
  if (!choice) return "auto";
  if (typeof choice === "string") return choice;
  
  switch (choice.type) {
    case "auto": return "auto";
    case "none": return "none";
    case "any": return "required";
    case "tool": return { type: OPENAI_BLOCK.FUNCTION, function: { name: choice.name } };
    default: return "auto";
  }
}

// Register
register(FORMATS.CLAUDE, FORMATS.OPENAI, claudeToOpenAIRequest, null);
