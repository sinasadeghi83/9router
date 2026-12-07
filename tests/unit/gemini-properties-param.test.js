/**
 * Regression test for #4306
 *
 * OpenAI→Gemini tool schema conversion rejected tools whose parameters included
 * one literally named "properties" — real MCP servers such as Notion
 * (notion-create-pages, notion-update-page) and Atlassian (getJiraIssue) hit it.
 *
 * Root cause: the sanitizer walked every nested object as if it were a Schema
 * node, so the key "properties" inside a property map was mistaken for the
 * schema keyword and the whole map was dropped. An earlier workaround renamed
 * the parameter to "properties_" (and patched the parallel `required` array),
 * which broke MCP argument names: the tool function still expects
 * `properties`, so the model's argument was silently lost.
 *
 * Fix: walk Schema nodes and their property maps separately (`forEachSubschema`)
 * and let the Gemini proto-field whitelist prune only unknown schema fields. A
 * parameter named `properties` is a key in a property map, so it survives intact
 * — neither dropped nor renamed — at the top level, inside nested objects and
 * inside array items, while the real `properties` keyword is still removed
 * whenever the node is not an object schema.
 */

import { describe, it, expect } from "vitest";
import { cleanJSONSchemaForAntigravity } from "../../open-sse/translator/formats/gemini.js";
import { openaiToGeminiRequest } from "../../open-sse/translator/request/openai-to-gemini.js";

describe("cleanJSONSchemaForAntigravity — 'properties' parameter name (#4306)", () => {
  it("preserves a required top-level parameter named 'properties'", () => {
    const schema = {
      type: "object",
      properties: {
        a: { type: "string" },
        properties: { type: "array", items: { type: "string" } }
      },
      required: ["a", "properties"]
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    expect(result.properties).toHaveProperty("properties");
    expect(result.properties).not.toHaveProperty("properties_");
    expect(result.required).toContain("properties");
    expect(result.required).not.toContain("properties_");
    expect(result.properties.a).toEqual({ type: "string" });
    expect(result.properties.properties).toEqual({ type: "array", items: { type: "string" } });
  });

  it("preserves 'properties' inside a nested object property", () => {
    const schema = {
      type: "object",
      properties: {
        outer: {
          type: "object",
          properties: {
            properties: { type: "string" },
            other: { type: "number" }
          },
          required: ["properties"]
        }
      }
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    const outer = result.properties.outer;
    expect(outer.properties).toHaveProperty("properties");
    expect(outer.properties).not.toHaveProperty("properties_");
    expect(outer.required).toEqual(["properties"]);
    expect(outer.properties.other).toEqual({ type: "number" });
  });

  it("preserves 'properties' inside array item schemas", () => {
    const schema = {
      type: "object",
      properties: {
        entries: {
          type: "array",
          items: {
            type: "object",
            properties: { properties: { type: "object", properties: { x: { type: "string" } } } },
            required: ["properties"]
          }
        }
      }
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    const items = result.properties.entries.items;
    expect(items.properties).toHaveProperty("properties");
    expect(items.properties).not.toHaveProperty("properties_");
    expect(items.required).toEqual(["properties"]);
    expect(items.properties.properties.properties).toHaveProperty("x");
  });

  it("does not rename the 'properties' keyword itself (the object sub-schema map)", () => {
    const schema = {
      type: "object",
      properties: {
        name: { type: "string" }
      }
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    // The top-level 'properties' keyword must still exist and stay a map of schemas
    expect(result).toHaveProperty("properties");
    expect(result.properties).toHaveProperty("name");
    expect(result).not.toHaveProperty("properties_");
  });

  it("keeps an optional parameter named 'properties' without inventing required entries", () => {
    const schema = {
      type: "object",
      properties: {
        properties: { type: "object", properties: { x: { type: "string" } } },
        other: { type: "string" }
      }
      // no required array
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    expect(result.properties).toHaveProperty("properties");
    expect(result.properties).not.toHaveProperty("properties_");
    expect(result.properties.properties.properties).toHaveProperty("x");
    expect(result.required).toBeUndefined();
  });

  it("keeps schemas with no 'properties' parameter untouched", () => {
    const schema = {
      type: "object",
      properties: {
        name: { type: "string" },
        count: { type: "integer" }
      },
      required: ["name"]
    };
    const result = cleanJSONSchemaForAntigravity(structuredClone(schema));
    expect(result.properties).toHaveProperty("name");
    expect(result.properties).toHaveProperty("count");
    expect(result.required).toEqual(["name"]);
  });

  it("keeps the MCP argument name end-to-end in a Gemini function declaration", () => {
    const request = openaiToGeminiRequest("gemini-3-flash", {
      messages: [{ role: "user", content: "Create a page" }],
      tools: [{
        type: "function",
        function: {
          name: "notion_create_pages",
          parameters: {
            type: "object",
            properties: {
              parent: { type: "string" },
              properties: {
                type: "object",
                properties: { title: { type: "array", items: { type: "object" } } }
              }
            },
            required: ["parent", "properties"]
          }
        }
      }]
    }, false);

    const [decl] = request.tools[0].functionDeclarations;
    expect(decl.parameters.properties).toHaveProperty("properties");
    expect(decl.parameters.properties).not.toHaveProperty("properties_");
    expect(decl.parameters.required).toEqual(["parent", "properties"]);
    // The nested "title" parameter name survives even though "title" is a pruned keyword
    expect(decl.parameters.properties.properties.properties).toHaveProperty("title");
  });
});
