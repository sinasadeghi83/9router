import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../open-sse/translator/concerns/image.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fetchImageAsBase64: vi.fn(async () => ({ url: "data:image/png;base64,QUJD", mimeType: "image/png" })),
  };
});

import "./registerAll.js";
import { translateRequest, translateResponse, initState } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { ResponsesRequestValidationError } from "../../open-sse/translator/errors.js";
import { prefetchRemoteImages } from "../../open-sse/translator/concerns/prefetch.js";
import { fetchImageAsBase64 } from "../../open-sse/translator/concerns/image.js";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getModelUpstreamId } from "../../open-sse/config/providerModels.js";
import { hasValuableContent } from "../../open-sse/utils/streamHelpers.js";
import { createSSEStream } from "../../open-sse/utils/stream.js";
import { translateNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { getGeminiThoughtSignatureSync } from "../../open-sse/services/thoughtSignatureStore.js";
import { filterUsageForFormat } from "../../open-sse/utils/usageTracking.js";

function runRequest(sourceFormat, model, body, stripList = []) {
  return translateRequest(
    sourceFormat,
    FORMATS.ANTIGRAVITY,
    model,
    body,
    true,
    null,
    "antigravity",
    null,
    stripList
  );
}

async function runSSEStream(chunks, { sourceFormat, targetFormat = FORMATS.ANTIGRAVITY, model = "gemini-4-neon", body = {}, customToolNames = null, toolNameMap = null, provider = "antigravity" }) {
  const stream = createSSEStream({
    mode: "translate",
    targetFormat,
    sourceFormat,
    provider,
    model,
    body,
    customToolNames,
    toolNameMap,
  });

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();

  const writeAll = (async () => {
    for (const chunk of chunks) {
      await writer.write(encoder.encode(chunk));
    }
    await writer.close();
  })();

  let raw = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
  }
  await writeAll;

  const events = [];
  for (const frame of raw.split("\n\n")) {
    const trimmed = frame.trim();
    if (!trimmed) continue;
    const lines = trimmed.split("\n");
    let eventName = null;
    const dataParts = [];
    for (const line of lines) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataParts.push(line.slice(5).trim());
    }
    const payload = dataParts.join("\n");
    if (!payload || payload === "[DONE]") {
      if (payload === "[DONE]") events.push({ event: eventName, done: true });
      continue;
    }
    events.push({ event: eventName, data: JSON.parse(payload) });
  }
  return { raw, events };
}

beforeEach(() => {
  fetchImageAsBase64.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Antigravity translation paths (Responses, Chat Completions, Claude)", () => {
  describe("Request — Unified pipeline & Claude-on-AG parity", () => {
    it("uses unified CloudCode Gemini envelope for Claude-on-AG across all 3 source formats", () => {
      const executor = new AntigravityExecutor();
      const openaiBody = {
        model: "claude-sonnet-5-5",
        messages: [
          { role: "system", content: "Policy one" },
          { role: "developer", content: "Policy two" },
          { role: "user", content: "Hi" },
        ],
      };
      const responsesBody = {
        model: "claude-opus-4-6-thinking",
        instructions: "Top instruction",
        input: [
          { role: "developer", content: "Dev instruction" },
          { role: "user", content: [{ type: "input_text", text: "Hi" }] },
        ],
      };
      const claudeBody = {
        model: "claude-sonnet-5-5",
        system: [{ type: "text", text: "Claude system" }],
        messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      };

      const resOpenAI = runRequest(FORMATS.OPENAI, "claude-sonnet-5-5", openaiBody);
      const resResponses = runRequest(FORMATS.OPENAI_RESPONSES, "claude-opus-4-6-thinking", responsesBody);
      const resClaude = runRequest(FORMATS.CLAUDE, "claude-sonnet-5-5", claudeBody);

      for (const r of [resOpenAI, resResponses, resClaude]) {
        expect(r.request).toBeDefined();
        expect(Array.isArray(r.request.contents)).toBe(true);
        expect(r.messages).toBeUndefined();
        const transformed = executor.transformRequest(r.model, r, true, {});
        const sysTexts = (transformed.request.systemInstruction?.parts || []).map((p) => p.text).join("\n");
        expect(sysTexts).toContain("You are Antigravity");
        expect(sysTexts).not.toContain("Claude Code");
      }

      const openaiSys = resOpenAI.request.systemInstruction.parts.map((p) => p.text).join("\n");
      expect(openaiSys).toContain("Policy one");
      expect(openaiSys).toContain("Policy two");

      const respSys = resResponses.request.systemInstruction.parts.map((p) => p.text).join("\n");
      expect(respSys).toContain("Top instruction");
      expect(respSys).toContain("Dev instruction");
    });

    it("AntigravityExecutor.transformRequest preserves non-function tool groups, toolConfig, and thinking temperature behavior", () => {
      const executor = new AntigravityExecutor();
      const bodyWithThinking = {
        request: {
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
          generationConfig: {
            temperature: 0.7,
            thinkingConfig: { thinkingBudget: 8192, includeThoughts: true },
          },
          tools: [
            { functionDeclarations: [{ name: "calc", description: "calc", parameters: { type: "object" } }] },
            { googleSearch: {} },
          ],
          toolConfig: {
            functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["calc"] },
          },
        },
      };

      const transformedClaude = executor.transformRequest("claude-sonnet-5-5", bodyWithThinking, true, {});
      expect(transformedClaude.request.tools).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ googleSearch: {} }),
          expect.objectContaining({ functionDeclarations: expect.any(Array) }),
        ])
      );
      expect(transformedClaude.request.toolConfig).toEqual({
        functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["calc"] },
      });
      expect(transformedClaude.request.generationConfig.temperature).toBeUndefined();

      const bodyNoThinking = {
        request: {
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
          generationConfig: { temperature: 0 },
        },
      };
      const transformedZeroTemp = executor.transformRequest("claude-sonnet-5-5", bodyNoThinking, true, {});
      expect(transformedZeroTemp.request.generationConfig.temperature).toBe(0);
    });

    it("handles _toolNameMap reverse-mapping, _customToolNames propagation, tool_choice modes, is_error, and single-wrapped results", () => {
      const translated = runRequest(
        FORMATS.OPENAI_RESPONSES,
        "gemini-4-neon",
        {
          model: "gemini-4-neon",
          input: [
            { role: "user", content: "Check weather and run custom patch" },
            { type: "function_call", call_id: "call_w1", name: "get/weather@v1", arguments: '{"city":"NYC"}' },
            { type: "function_call_output", call_id: "call_w1", output: "sunny" },
            { type: "custom_tool_call", call_id: "cust_1", name: "apply_patch", input: "*** Begin Patch" },
            { type: "custom_tool_call_output", call_id: "cust_1", output: "patched" },
          ],
          tools: [
            { type: "function", name: "get/weather@v1", parameters: { type: "object", properties: { city: { type: "string" } } } },
            { type: "custom", name: "apply_patch", description: "Apply patch" },
          ],
          tool_choice: {
            type: "allowed_tools",
            mode: "required",
            tools: [{ type: "function", name: "get/weather@v1" }],
          },
        }
      );

      expect(translated._customToolNames).toBeInstanceOf(Set);
      expect(translated._customToolNames.has("apply_patch")).toBe(true);
      expect(translated.request.toolConfig?.functionCallingConfig?.mode).toBe("ANY");
      const declNames = translated.request.tools?.[0]?.functionDeclarations?.map((d) => d.name) || [];
      expect(declNames).toHaveLength(1);
      expect(translated._toolNameMap?.get(declNames[0])).toBe("get/weather@v1");

      const namedChoice = runRequest(FORMATS.OPENAI_RESPONSES, "gemini-4-neon", {
        model: "gemini-4-neon",
        input: [{ role: "user", content: "Check weather" }],
        tools: [{ type: "function", name: "get/weather@v1", parameters: { type: "object" } }],
        tool_choice: { type: "function", name: "get/weather@v1" },
      });
      const allowed = namedChoice.request.toolConfig?.functionCallingConfig?.allowedFunctionNames || [];
      expect(allowed).toEqual([declNames[0]]);

      const fnRespParts = translated.request.contents
        .flatMap((c) => c.parts || [])
        .filter((p) => p.functionResponse);
      expect(fnRespParts[0].functionResponse.response).toEqual({ result: "sunny" });
      expect(fnRespParts[1].functionResponse.response).toEqual({ result: "patched" });

      const claudeErr = runRequest(FORMATS.CLAUDE, "claude-opus-4-6-thinking", {
        model: "claude-opus-4-6-thinking",
        messages: [
          { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "bash", input: { cmd: "false" } }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", is_error: true, content: "exit 1" }] },
        ],
        tools: [{ name: "bash", input_schema: { type: "object" } }],
        tool_choice: { type: "none" },
      });
      expect(claudeErr.request.toolConfig).toEqual({ functionCallingConfig: { mode: "NONE" } });
      const errResp = claudeErr.request.contents.flatMap((c) => c.parts).find((p) => p.functionResponse);
      expect(errResp.functionResponse.response).toEqual({ error: "exit 1" });
    });

    it("normalizes duplicate tool call IDs so each pair stays unambiguous", () => {
      const out = runRequest(FORMATS.OPENAI, "claude-sonnet-5-5", {
        model: "claude-sonnet-5-5",
        messages: [
          { role: "assistant", tool_calls: [{ id: "dup_id", type: "function", function: { name: "a", arguments: "{}" } }, { id: "dup_id", type: "function", function: { name: "b", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "dup_id", content: "first" },
          { role: "tool", tool_call_id: "dup_id", content: "second" },
        ],
        tools: [
          { type: "function", function: { name: "a", parameters: { type: "object" } } },
          { type: "function", function: { name: "b", parameters: { type: "object" } } },
        ],
      });
      const callIds = out.request.contents.flatMap((c) => c.parts).filter((p) => p.functionCall).map((p) => p.functionCall.id);
      const respIds = out.request.contents.flatMap((c) => c.parts).filter((p) => p.functionResponse).map((p) => p.functionResponse.id);
      expect(new Set(callIds).size).toBe(2);
      expect(respIds).toEqual(callIds);
    });
  });

  describe("Request — Media, multimodal tool results, and prefetch", () => {
    it("maps Responses input_file (PDF) and multimodal function_call_output to Gemini parts", () => {
      const out = runRequest(FORMATS.OPENAI_RESPONSES, "gemini-4-neon", {
        model: "gemini-4-neon",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "Inspect PDF" },
              { type: "input_file", filename: "doc.pdf", file_data: "JVBERi0xLjQK" },
            ],
          },
          { type: "function_call", call_id: "fc_img", name: "screenshot", arguments: "{}" },
          {
            type: "function_call_output",
            call_id: "fc_img",
            output: [
              { type: "input_text", text: "Captured image" },
              { type: "input_image", image_url: "data:image/png;base64,PNGDATA" },
            ],
          },
        ],
        tools: [{ type: "function", name: "screenshot", parameters: { type: "object" } }],
      });

      const allParts = out.request.contents.flatMap((c) => c.parts);
      expect(allParts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ inlineData: { mime_type: "application/pdf", data: "JVBERi0xLjQK" } }),
          expect.objectContaining({ functionResponse: expect.objectContaining({ response: { result: "Captured image" } }) }),
          expect.objectContaining({ inlineData: { mime_type: "image/png", data: "PNGDATA" } }),
        ])
      );
    });

    it("maps Claude URL images, PDF/text documents, and multimodal tool_result blocks", () => {
      const out = runRequest(FORMATS.CLAUDE, "gemini-4-neon", {
        model: "gemini-4-neon",
        messages: [
          {
            role: "user",
            content: [
              { type: "image", source: { type: "url", url: "https://example.com/cat.png" } },
              { type: "document", source: { type: "base64", media_type: "application/pdf", data: "PDFB64" } },
              { type: "document", source: { type: "text", media_type: "text/plain", data: "Plain doc text" } },
            ],
          },
          { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "view", input: {} }] },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "t1",
                content: [
                  { type: "text", text: "Rendered screenshot" },
                  { type: "image", source: { type: "url", url: "https://example.com/view.png" } },
                ],
              },
            ],
          },
        ],
        tools: [{ name: "view", input_schema: { type: "object" } }],
      });

      const allParts = out.request.contents.flatMap((c) => c.parts);
      expect(allParts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ fileData: { mimeType: "image/png", fileUri: "https://example.com/cat.png" } }),
          expect.objectContaining({ inlineData: { mime_type: "application/pdf", data: "PDFB64" } }),
          expect.objectContaining({ text: "Plain doc text" }),
          expect.objectContaining({ functionResponse: expect.objectContaining({ response: { result: "Rendered screenshot" } }) }),
          expect.objectContaining({ fileData: { mimeType: "image/png", fileUri: "https://example.com/view.png" } }),
        ])
      );
    });

    it("maps OpenAI file_url and audio_url URL blocks cleanly", () => {
      const out = runRequest(FORMATS.OPENAI, "gemini-4-neon", {
        model: "gemini-4-neon",
        messages: [
          {
            role: "user",
            content: [
              { type: "file", file: { file_url: "https://example.com/spec.pdf", mime_type: "application/pdf" } },
              { type: "audio_url", audio_url: { url: "https://example.com/clip.mp3" } },
            ],
          },
        ],
      });
      const parts = out.request.contents[0].parts;
      expect(parts).toEqual(
        expect.arrayContaining([
          { fileData: { mimeType: "application/pdf", fileUri: "https://example.com/spec.pdf" } },
          { fileData: { mimeType: "audio/mpeg", fileUri: "https://example.com/clip.mp3" } },
        ])
      );
    });

    it("prefetchRemoteImages inlines remote URLs in Responses input + tool output and Claude tool_result", async () => {
      const responsesBody = {
        input: [
          { role: "user", content: [{ type: "input_image", image_url: "https://cdn.example.com/a.png" }] },
          {
            type: "function_call_output",
            call_id: "c1",
            output: [{ type: "input_image", image_url: "https://cdn.example.com/b.png" }],
          },
        ],
      };
      const convertedResp = await prefetchRemoteImages(responsesBody, FORMATS.OPENAI_RESPONSES, FORMATS.ANTIGRAVITY);
      expect(convertedResp).toBe(2);
      expect(responsesBody.input[0].content[0].image_url).toMatch(/^data:image\/png;base64,/);
      expect(responsesBody.input[1].output[0].image_url).toMatch(/^data:image\/png;base64,/);

      const claudeBody = {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu1",
                content: [{ type: "image", source: { type: "url", url: "https://cdn.example.com/c.png" } }],
              },
            ],
          },
        ],
      };
      const convertedClaude = await prefetchRemoteImages(claudeBody, FORMATS.CLAUDE, FORMATS.ANTIGRAVITY);
      expect(convertedClaude).toBe(1);
      expect(claudeBody.messages[0].content[0].content[0].source.type).toBe("base64");
      expect(claudeBody.messages[0].content[0].content[0].source.media_type).toBe("image/png");
    });
  });

  describe("Request — Parameters, capabilities, and stateless Responses validation", () => {
    it("forwards max_tokens=100000 from Claude, max_completion_tokens/stop/seed/penalties from OpenAI, and structured output fallback on Claude-on-AG", () => {
      const claudeLarge = runRequest(FORMATS.CLAUDE, "gemini-4-hydrogen", {
        model: "gemini-4-hydrogen",
        max_tokens: 100000,
        stop_sequences: ["STOP_HERE"],
        output_config: {
          format: { type: "json_schema", schema: { type: "object", properties: { ok: { type: "boolean" } } } },
        },
        messages: [{ role: "user", content: "Hi" }],
      });
      expect(claudeLarge.request.generationConfig.maxOutputTokens).toBe(100000);
      expect(claudeLarge.request.generationConfig.stopSequences).toEqual(["STOP_HERE"]);
      expect(claudeLarge.request.generationConfig.responseMimeType).toBe("application/json");
      expect(claudeLarge.request.generationConfig.responseSchema).toBeDefined();

      const claudeStructuredOnClaudeAG = runRequest(FORMATS.OPENAI, "claude-sonnet-5-5", {
        model: "claude-sonnet-5-5",
        max_completion_tokens: 4096,
        temperature: 0,
        seed: 42,
        presence_penalty: 0.5,
        frequency_penalty: 0.25,
        n: 1,
        stop: "DONE",
        response_format: {
          type: "json_schema",
          json_schema: { name: "out", schema: { type: "object", properties: { answer: { type: "string" } } } },
        },
        messages: [{ role: "user", content: "Hi" }],
      });
      const gc = claudeStructuredOnClaudeAG.request.generationConfig;
      expect(gc.maxOutputTokens).toBe(4096);
      expect(gc.temperature).toBe(0);
      expect(gc.stopSequences).toEqual(["DONE"]);
      expect(gc.seed).toBeUndefined();
      expect(gc.responseSchema).toBeUndefined();
      const sysText = claudeStructuredOnClaudeAG.request.systemInstruction.parts.map((p) => p.text).join("\n");
      expect(sysText).toContain("valid JSON");
      expect(sysText).toContain("answer");

      const geminiParams = runRequest(FORMATS.OPENAI, "gemini-2.5-pro", {
        model: "gemini-2.5-pro",
        seed: 42,
        presence_penalty: 0.5,
        frequency_penalty: 0.25,
        n: 2,
        messages: [{ role: "user", content: "Hi" }],
      });
      expect(geminiParams.request.generationConfig.seed).toBe(42);
      expect(geminiParams.request.generationConfig.presencePenalty).toBe(0.5);
      expect(geminiParams.request.generationConfig.frequencyPenalty).toBe(0.25);
      expect(geminiParams.request.generationConfig.candidateCount).toBe(2);
    });

    it("honors reasoning.summary='none', updates PDF capabilities, and resolves none/off & budget upstream tiers", () => {
      const noSummary = runRequest(FORMATS.OPENAI_RESPONSES, "gemini-4-neon", {
        model: "gemini-4-neon",
        reasoning: { effort: "high", summary: "none" },
        input: "Think silently",
      });
      expect(noSummary.request.generationConfig.thinkingConfig?.includeThoughts).toBe(false);

      expect(getCapabilitiesForModel("antigravity", "gemini-4-neon").pdf).toBe(true);
      expect(getCapabilitiesForModel("antigravity", "gemini-4-hydrogen").pdf).toBe(true);
      expect(getCapabilitiesForModel("antigravity", "gemini-3-flash").pdf).toBe(true);
      expect(getCapabilitiesForModel("antigravity", "gemini-2.5-pro").pdf).toBe(true);

      expect(getModelUpstreamId("ag", "gemini-4-hydrogen", { reasoning_effort: "none" })).toBe("gemini-4-hydrogen-low(low)");
      expect(getModelUpstreamId("ag", "gemini-4-hydrogen", { output_config: { effort: "off" } })).toBe("gemini-4-hydrogen-low(low)");
      expect(getModelUpstreamId("ag", "gemini-4-hydrogen", { thinking: { type: "enabled", budget_tokens: 24576 } })).toBe("gemini-4-hydrogen-high(high)");
    });

    it("rejects hard-stateful Responses fields for Antigravity while allowing store=false, input='', and incomplete function_call", () => {
      for (const badBody of [
        { previous_response_id: "resp_1", input: "hi" },
        { conversation: "conv_1", input: "hi" },
        { background: true, input: "hi" },
        { store: true, input: "hi" },
        { input: [{ type: "item_reference", id: "item_1" }] },
      ]) {
        expect(() => runRequest(FORMATS.OPENAI_RESPONSES, "gemini-4-neon", badBody)).toThrow(
          ResponsesRequestValidationError
        );
      }

      const emptyOk = runRequest(FORMATS.OPENAI_RESPONSES, "gemini-4-neon", {
        store: false,
        input: "",
      });
      expect(emptyOk.request.contents).toHaveLength(1);

      const incompleteOnly = runRequest(FORMATS.OPENAI_RESPONSES, "gemini-4-neon", {
        input: [
          { type: "function_call", status: "incomplete", call_id: "c_inc", name: "", arguments: "{" },
          { role: "user", content: "Continue" },
        ],
      });
      const fnCalls = incompleteOnly.request.contents.flatMap((c) => c.parts).filter((p) => p.functionCall);
      expect(fnCalls).toEqual([]);
    });
  });

  describe("Streaming responses", () => {
    it("unwraps Antigravity response.candidates, preserves usageMetadata, and strips _thought_signature for OpenAI Chat clients", async () => {
      const chunks = [
        `data: ${JSON.stringify({
          response: {
            candidates: [{ content: { role: "model", parts: [{ thought: true, text: "thinking...", thoughtSignature: "sig_secret" }, { text: "Hello " }] } }],
          },
        })}\n\n`,
        `data: ${JSON.stringify({
          response: {
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 3, cachedContentTokenCount: 2, totalTokenCount: 18 },
            candidates: [{ content: { role: "model", parts: [{ text: "world" }] }, finishReason: "STOP" }],
          },
        })}\n\n`,
      ];

      const { events } = await runSSEStream(chunks, {
        sourceFormat: FORMATS.OPENAI,
        model: "claude-sonnet-5-5",
      });
      expect(JSON.stringify(events)).not.toContain("_thought_signature");
      const contentJoined = events
        .map((e) => e.data?.choices?.[0]?.delta?.content || "")
        .join("");
      expect(contentJoined).toBe("Hello world");
      const usageChunk = events.find((e) => e.data?.usage?.completion_tokens === 8);
      expect(usageChunk).toBeDefined();
      expect(usageChunk.data.usage.prompt_tokens_details?.cached_tokens).toBe(2);
      expect(usageChunk.data.usage.completion_tokens_details?.reasoning_tokens).toBe(3);

      // Trailing usage-only chunk updates state.usage without throwing
      const directState = initState(FORMATS.OPENAI);
      expect(
        translateResponse(
          FORMATS.ANTIGRAVITY,
          FORMATS.OPENAI,
          { response: { usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 6, totalTokenCount: 10 } } },
          directState
        )
      ).toEqual([]);
      expect(directState.usage).toEqual({ prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 });
    });

    it("keeps delta.images and signature_delta in hasValuableContent", () => {
      expect(hasValuableContent({ choices: [{ delta: { images: [{ image_url: { url: "data:image/png;base64,AAA" } }] } }] }, FORMATS.OPENAI)).toBe(true);
      expect(hasValuableContent({ type: "content_block_delta", delta: { type: "signature_delta", signature: "sig_1" } }, FORMATS.CLAUDE)).toBe(true);
    });

    it("emits signature_delta before content_block_stop on Claude stream and flushes EOF cleanly", async () => {
      const chunks = [
        `data: ${JSON.stringify({
          response: {
            candidates: [{ content: { role: "model", parts: [{ thought: true, text: "Plan", thoughtSignature: "sig_abc" }] } }],
          },
        })}\n\n`,
        `data: ${JSON.stringify({
          response: {
            candidates: [{ content: { role: "model", parts: [{ text: "Answer" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
          },
        })}\n\n`,
      ];

      const { events } = await runSSEStream(chunks, {
        sourceFormat: FORMATS.CLAUDE,
        model: "claude-opus-4-6-thinking",
        body: { thinking: { type: "enabled", budget_tokens: 1024 } },
      });

      const sigIdx = events.findIndex((e) => e.data?.type === "content_block_delta" && e.data?.delta?.type === "signature_delta");
      const firstStopIdx = events.findIndex((e) => e.data?.type === "content_block_stop");
      expect(sigIdx).toBeGreaterThan(-1);
      expect(firstStopIdx).toBeGreaterThan(sigIdx);
      expect(events[sigIdx].data.delta.signature).toBe("sig_abc");
      expect(events.some((e) => e.data?.type === "message_stop")).toBe(true);
    });

    it("handles Responses streaming: monotonic output_index, literal <think> text, incomplete status, reasoning suppression, and EOF flush", async () => {
      const chunks = [
        `data: ${JSON.stringify({
          response: {
            candidates: [{ content: { role: "model", parts: [{ thought: true, text: "Hidden thought" }] } }],
          },
        })}\n\n`,
        `data: ${JSON.stringify({
          response: {
            candidates: [{ content: { role: "model", parts: [{ text: "<think>literal tag</think> ok" }] } }],
          },
        })}\n\n`,
        `data: ${JSON.stringify({
          response: {
            candidates: [{
              content: { role: "model", parts: [{ functionCall: { id: "c_1", name: "apply_patch", args: { input: "patch" } } }] },
              finishReason: "MAX_TOKENS",
            }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
          },
        })}\n\n`,
      ];

      const { events } = await runSSEStream(chunks, {
        sourceFormat: FORMATS.OPENAI_RESPONSES,
        model: "gemini-4-neon",
        customToolNames: new Set(["apply_patch"]),
      });

      const added = events.filter((e) => e.data?.type === "response.output_item.added").map((e) => e.data);
      expect(added.map((a) => a.output_index)).toEqual([0, 1, 2]);
      expect(added.map((a) => a.item.type)).toEqual(["reasoning", "message", "custom_tool_call"]);

      const textDelta = events
        .filter((e) => e.data?.type === "response.output_text.delta")
        .map((e) => e.data.delta)
        .join("");
      expect(textDelta).toBe("<think>literal tag</think> ok");

      const incomplete = events.find((e) => e.data?.type === "response.incomplete");
      expect(incomplete).toBeDefined();
      expect(incomplete.data.response.model).toBe("gemini-4-neon");
      expect(incomplete.data.response.incomplete_details).toEqual({ reason: "max_output_tokens" });
      expect(incomplete.data.response.output).toHaveLength(3);

      // reasoning.summary === "none" suppresses reasoning items
      const suppressed = await runSSEStream(chunks, {
        sourceFormat: FORMATS.OPENAI_RESPONSES,
        model: "gemini-4-neon",
        body: { reasoning: { summary: "none" } },
        customToolNames: new Set(["apply_patch"]),
      });
      const suppressedTypes = suppressed.events
        .filter((e) => e.data?.type === "response.output_item.added")
        .map((e) => e.data.item.type);
      expect(suppressedTypes).toEqual(["message", "custom_tool_call"]);

      // Direct translateResponse(..., null, state) flushes Step 2 on EOF
      const state = initState(FORMATS.OPENAI_RESPONSES);
      state.targetFormat = FORMATS.ANTIGRAVITY;
      const mid = translateResponse(
        FORMATS.ANTIGRAVITY,
        FORMATS.OPENAI_RESPONSES,
        { response: { candidates: [{ content: { role: "model", parts: [{ text: "hi" }] }, finishReason: "STOP" }] } },
        state
      );
      const flushed = translateResponse(FORMATS.ANTIGRAVITY, FORMATS.OPENAI_RESPONSES, null, state);
      const allDirect = [...(mid || []), ...(flushed || [])].map((e) => e?.data?.type || e?.type || e?.event);
      expect(allDirect).toContain("response.completed");
    });
  });

  describe("Non-streaming responses", () => {
    it("translates Antigravity non-streaming response to OpenAI, Responses, and Claude with usage details, finishReason, functionCall.id, and signature persistence", () => {
      const agBody = {
        response: {
          modelVersion: "gemini-4-neon",
          candidates: [
            {
              finishReason: "MAX_TOKENS",
              content: {
                role: "model",
                parts: [
                  { thought: true, text: "thinking" },
                  { text: "partial answer" },
                  { functionCall: { id: "fc_native_9", name: "apply_patch", args: { input: "diff" } }, thoughtSignature: "sig_store_me" },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 25,
            thoughtsTokenCount: 10,
            cachedContentTokenCount: 40,
            totalTokenCount: 135,
          },
        },
      };

      const openaiOut = translateNonStreamingResponse(
        agBody,
        FORMATS.ANTIGRAVITY,
        FORMATS.OPENAI,
        null,
        null,
        "gemini-4-neon",
        null,
        "sess_nonstream"
      );
      expect(openaiOut.choices[0].finish_reason).toBe("length");
      expect(openaiOut.choices[0].message.tool_calls[0].id).toBe("fc_native_9");
      expect(openaiOut.usage.completion_tokens).toBe(35);
      expect(openaiOut.usage.prompt_tokens_details?.cached_tokens).toBe(40);
      expect(openaiOut.usage.completion_tokens_details?.reasoning_tokens).toBe(10);
      expect(getGeminiThoughtSignatureSync("fc_native_9", "sess_nonstream", "gemini-4-neon")).toBe("sig_store_me");

      const responsesOut = translateNonStreamingResponse(
        agBody,
        FORMATS.ANTIGRAVITY,
        FORMATS.OPENAI_RESPONSES,
        ["apply_patch"],
        null,
        "gemini-4-neon"
      );
      expect(responsesOut.status).toBe("incomplete");
      expect(responsesOut.incomplete_details).toEqual({ reason: "max_output_tokens" });
      expect(responsesOut.output.some((o) => o.type === "custom_tool_call" && o.call_id === "fc_native_9")).toBe(true);
      const filteredUsage = filterUsageForFormat(responsesOut.usage, FORMATS.OPENAI_RESPONSES);
      expect(filteredUsage.total_tokens).toBe(135);

      const claudeOut = translateNonStreamingResponse(
        agBody,
        FORMATS.ANTIGRAVITY,
        FORMATS.CLAUDE,
        null,
        null,
        "claude-sonnet-5-5"
      );
      expect(claudeOut.stop_reason).toBe("max_tokens");
      expect(claudeOut.content.some((c) => c.type === "tool_use" && c.id === "fc_native_9")).toBe(true);
    });
  });
});
