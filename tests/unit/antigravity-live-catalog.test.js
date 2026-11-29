import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ connections: [], catalogs: new Map(), aliases: {} }));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => mocks.connections,
  getSettings: async () => ({}),
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => mocks.aliases,
  getProxyPools: async () => [],
  updateProviderConnection: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/shared/constants/providers.js", async (original) => ({ ...await original(), FREE_PROVIDERS: {} }));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({}),
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/sse/services/antigravityOAuth.js", () => ({
  withAntigravityOAuth: (connection, operation) => operation(connection),
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: async (_url, request) => {
    const token = request.headers.Authorization.slice("Bearer ".length);
    return mocks.catalogs.has(token)
      ? Response.json(mocks.catalogs.get(token))
      : new Response(null, { status: 503 });
  },
}));

import { getAntigravityCatalog, listAntigravityCatalogs, resolveAntigravitySearchModel, unionAntigravityModels } from "@/sse/services/antigravityCatalog.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { getProviderCredentials } from "@/sse/services/auth.js";
import { antigravityCatalogKeys, catalogAntigravityModels, parseAntigravityModels } from "open-sse/services/antigravityModels.js";

describe("Antigravity live model discovery", () => {
  it("filters App-only models and preserves catalog capabilities on resolvable aliases", () => {
    const entries = parseAntigravityModels({ models: {
      "models/gemini-4-neon-medium": { maxTokens: 512_000, supportsImages: true },
      "gemini-pro-orchestrator": {},
      "tab_flash_lite_preview": {},
      "hidden-model": { isInternal: true },
      "retired-model": { isDisabled: true },
    } });
    const models = catalogAntigravityModels(entries);
    expect([...antigravityCatalogKeys(entries)]).toEqual(["gemini-4-neon-medium"]);
    expect(models.map(({ id }) => id)).toEqual(["gemini-4-neon-medium", "gemini-4-neon"]);
    expect(models[1]).toMatchObject({ contextLength: 512_000, capabilities: { vision: true } });
    expect(parseAntigravityModels({ models: {} })).toEqual([]);
    expect(parseAntigravityModels({})).toBeNull();
  });

  it("lists the account union and routes a specified effort to its verified account", async () => {
    mocks.connections = [
      { id: "catalog-primary", provider: "antigravity", accessToken: "primary", priority: 1 },
      { id: "catalog-secondary", provider: "antigravity", accessToken: "secondary", priority: 2 },
    ];
    mocks.catalogs.set("primary", { models: { "gemini-4-neon-medium": {}, "gemini-4-carbon-medium": {} } });
    mocks.catalogs.set("secondary", { models: { "gemini-4-neon-high": {}, "gemini-4-hydrogen-medium": { maxTokens: 123_456 } } });
    const models = unionAntigravityModels(await listAntigravityCatalogs(mocks.connections));
    expect(models.map(({ id }) => id)).toEqual(expect.arrayContaining(["gemini-4-neon", "gemini-4-neon-high", "gemini-4-hydrogen", "gemini-4-carbon"]));
    const listed = await buildModelsList(["llm"]);
    const hydrogen = listed.find(({ id }) => id.endsWith("/gemini-4-hydrogen-medium"));
    expect(hydrogen?.context_length).toBe(123_456);
    expect(listed.some(({ id }) => id.endsWith("/gemini-4-argon-high"))).toBe(false);
    expect(await buildModelsList(["llm"], { id: hydrogen.id })).toEqual([hydrogen]);
    expect((await getProviderCredentials("antigravity", null, "gemini-4-neon", { checkAntigravityCatalog: true })).connectionId).toBe("catalog-primary");
    expect((await getProviderCredentials("antigravity", null, "gemini-4-neon", {
      checkAntigravityCatalog: true,
      modelBody: { reasoning_effort: "high" },
    })).connectionId).toBe("catalog-secondary");
    expect(await getProviderCredentials("antigravity", null, "retired-model", { checkAntigravityCatalog: true })).toEqual({ modelUnavailable: true });
    mocks.aliases = { "saved-legacy": "ag/retired-model" };
    expect((await getProviderCredentials("antigravity", null, "retired-model", { checkAntigravityCatalog: true })).connectionId).toBe("catalog-primary");
    expect(unionAntigravityModels(await listAntigravityCatalogs(mocks.connections)).map(({ id }) => id)).not.toContain("retired-model");
  });

  it("keeps a verified empty catalog and honors an account model selection", async () => {
    const empty = { id: "catalog-empty", accessToken: "empty" };
    const enabled = { id: "catalog-enabled", accessToken: "enabled", providerSpecificData: { enabledModels: ["gemini-4-hydrogen"] } };
    mocks.catalogs.set("empty", { models: {} });
    mocks.catalogs.set("enabled", { models: { "gemini-4-hydrogen-medium": {}, "gemini-4-carbon-medium": {} } });
    const emptyCatalog = await getAntigravityCatalog(empty);
    expect(unionAntigravityModels([{ connection: empty, catalog: emptyCatalog }])).toEqual([]);
    const models = unionAntigravityModels(await listAntigravityCatalogs([empty, enabled]));
    expect(models.map(({ id }) => id)).toEqual(["gemini-4-hydrogen-medium", "gemini-4-hydrogen"]);
  });
  it("selects an available grounding model for the selected account", async () => {
    const connection = { id: "catalog-search", accessToken: "search" };
    mocks.catalogs.set("search", { models: {
      "gemini-2.5-flash": { supportsGrounding: false },
      "gemini-4-hydrogen-medium": { supportsGrounding: true },
      "gemini-3.1-flash-image": {},
    } });
    expect(await resolveAntigravitySearchModel(connection, "gemini-2.5-flash"))
      .toBe("gemini-4-hydrogen-medium");
    expect(await resolveAntigravitySearchModel({
      ...connection, providerSpecificData: { enabledModels: ["gemini-2.5-flash"] },
    }, "gemini-2.5-flash")).toBeNull();
  });

});
