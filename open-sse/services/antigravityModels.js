import { ANTIGRAVITY_IDE_USER_AGENT } from "../providers/shared.js";
import { antigravityDirectFetch } from "../providers/antigravityClient.js";
import { acpAvailableModelsBody } from "../providers/antigravityAcp.js";
import { getModelUpstreamId, getModelsByProviderId } from "../config/providerModels.js";
import { U, fetchWithTimeout } from "./usage/shared.js";

const registry = getModelsByProviderId("antigravity");
const registryById = new Map(registry.map((model) => [model.id, model]));

export function isNativeAntigravityModel(id) {
  return id === "gemini-default" || /^tab[_-]/i.test(id) || /(?:^|[-_])orchestrator(?:$|[-_])/i.test(id);
}

export function antigravityModelId(model) {
  return typeof model === "string" ? model.replace(/^[^/]+\//, "").trim() : "";
}

export function antigravityModelKey(model, body) {
  const id = antigravityModelId(model);
  return getModelUpstreamId("ag", id, body)
    .replace(/-tiered\(([^()]+)\)\s*$/, "-$1")
    .replace(/\([^()]+\)\s*$/, "");
}

// Live capture of the desktop client: POST /v1internal:fetchAvailableModels with
// no client-version headers and, before a project is resolved, an empty body.
// 9router used to send X-Client-Name/X-Client-Version, which no build emits.
export function fetchAntigravityModels(accessToken, projectId, proxyOptions) {
  return fetchWithTimeout(U("antigravity").quotaApiUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
    },
    directFetch: antigravityDirectFetch,
    // ACP sends the project as an object ({"project": {"id": ...}}); when it is
    // unknown the router keeps {} so a cold catalog still works.
    body: acpAvailableModelsBody(projectId),
  }, 10_000, proxyOptions);
}

// An empty map is authoritative. A missing or malformed map is a discovery error.
export function parseAntigravityModels(data) {
  if (!data?.models || typeof data.models !== "object" || Array.isArray(data.models)) return null;
  return Object.entries(data.models).flatMap(([rawId, info]) => {
    const id = antigravityModelId(rawId);
    if (!id || !info || typeof info !== "object" || Array.isArray(info) ||
        info.isInternal || info.disabled || info.isDisabled || info.enabled === false ||
        id.includes("-disabled") || isNativeAntigravityModel(id)) return [];
    return [{ id, info }];
  });
}

export function catalogAntigravityModels(entries) {
  const models = new Map();
  for (const { id, info } of entries) {
    const known = registryById.get(id);
    const contextLength = info.maxTokens ?? info.contextLength;
    const maxOutputTokens = info.maxOutputTokens;
    const search = info.supportsGoogleSearch ?? info.supportsGrounding ?? info.supportsWebSearch;
    const capabilities = {
      ...(typeof search === "boolean" && { search }),
      ...(Number.isFinite(contextLength) && { contextWindow: contextLength }),
      ...(Number.isFinite(maxOutputTokens) && { maxOutput: maxOutputTokens }),
      ...(typeof info.supportsImages === "boolean" && { vision: info.supportsImages }),
      ...(typeof info.supportsThinking === "boolean" && { reasoning: info.supportsThinking }),
      ...(typeof info.supportsTools === "boolean" && { tools: info.supportsTools }),
    };
    const thinkingLevels = Array.isArray(info.thinkingLevels)
      ? info.thinkingLevels.filter((level) => typeof level === "string").map((level) => level.toLowerCase())
      : undefined;
    models.set(id, {
      ...known,
      id,
      name: info.displayName || known?.name || id,
      contextLength,
      maxOutputTokens,
      isVL: info.supportsImages,
      isReasoning: info.supportsThinking,
      capabilities,
      thinkingLevels,
    });
  }

  // Preserve aliases whose exact generation target is confirmed by this account.
  const keys = antigravityCatalogKeys(entries);
  for (const known of registry) {
    if (models.has(known.id)) continue;
    const key = antigravityModelKey(known.id);
    if (!keys.has(key)) continue;
    const target = models.get(key) || [...models.values()].find((model) => antigravityModelKey(model.id) === key);
    models.set(known.id, { ...target, ...known });
  }
  return [...models.values()];
}

export function antigravityAccountAllows(connection, requested, selected) {
  const enabled = connection.providerSpecificData?.enabledModels;
  if (!Array.isArray(enabled) || !enabled.length) return true;
  return enabled.some((model) => {
    const id = antigravityModelId(model);
    return id === selected || antigravityModelKey(id) === selected ||
      id === antigravityModelId(requested);
  });
}

export function antigravityCatalogKeys(entries) {
  const keys = new Set();
  for (const { id, info } of entries) {
    keys.add(antigravityModelKey(id));
    if (Array.isArray(info.thinkingLevels)) {
      for (const effort of info.thinkingLevels) {
        if (typeof effort === "string") keys.add(antigravityModelKey(id, { reasoning_effort: effort }));
      }
    }
    if (id.endsWith("-tiered")) {
      for (const effort of ["low", "medium", "high"]) keys.add(id.replace(/-tiered$/, `-${effort}`));
    }
  }
  return keys;
}
