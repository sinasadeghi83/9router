import { getModelUpstreamId } from "open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import {
  antigravityAccountAllows,
  antigravityCatalogKeys,
  antigravityModelKey,
  catalogAntigravityModels,
  fetchAntigravityModels,
  parseAntigravityModels,
} from "open-sse/services/antigravityModels.js";
import { withAntigravityOAuth } from "./antigravityOAuth.js";

const CATALOG_TTL_MS = 3 * 60_000;
const RETRY_DELAY_MS = 15_000;
const MAX_CACHED_CONNECTIONS = 256;
const cache = (globalThis[Symbol.for("9router.antigravityCatalogs")] ??= new Map());

export function getAntigravityCatalog(connection) {
  const id = connection.id || connection.connectionId;
  const project = connection.projectId || connection.providerSpecificData?.projectId || null;
  const account = connection.email || connection.name || id;
  const previous = cache.get(id);
  const entry = previous?.project === project && previous.account === account
    ? previous
    : { project, account };

  if (entry.pending) return entry.pending;
  if (entry.until > Date.now()) return Promise.resolve(entry.result);

  entry.pending = (async () => {
    try {
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      const response = await withAntigravityOAuth(connection, (credentials) =>
        fetchAntigravityModels(credentials.accessToken, credentials.projectId || project, proxy),
      { proxyOptions: proxy });
      if (!response.ok) throw new Error("Antigravity catalog unavailable");
      const entries = parseAntigravityModels(await response.json());
      if (!entries) throw new Error("Invalid Antigravity model catalog");
      const models = catalogAntigravityModels(entries);
      entry.result = { models, ids: antigravityCatalogKeys(entries), stale: false };
      entry.until = Date.now() + CATALOG_TTL_MS;
    } catch {
      entry.result = entry.result ? { ...entry.result, stale: true } : null;
      entry.until = Date.now() + RETRY_DELAY_MS;
    } finally {
      delete entry.pending;
    }
    return entry.result;
  })();
  if (id) {
    cache.delete(id);
    cache.set(id, entry);
    if (cache.size > MAX_CACHED_CONNECTIONS) cache.delete(cache.keys().next().value);
  }
  return entry.pending;
}

export function listAntigravityCatalogs(connections) {
  return Promise.all(connections.map(async (connection) => ({
    connection,
    catalog: await getAntigravityCatalog(connection),
  })));
}

export async function resolveAntigravitySearchModel(connection, defaultModel) {
  const catalog = await getAntigravityCatalog(connection);
  const allows = (id) => antigravityAccountAllows(connection, id, antigravityModelKey(id));
  if (!catalog) return defaultModel && allows(defaultModel) ? defaultModel : null;

  const available = catalog.models.filter((model) => {
    if (!allows(model.id) || model.kind === "image") return false;
    if (model.capabilities?.search !== undefined) return model.capabilities.search;
    if (model.id === defaultModel) return true;
    // Only use known Gemini search capability when the account omits grounding metadata.
    const caps = getCapabilitiesForModel("antigravity", model.id);
    return model.id.startsWith("gemini-") && caps.search && !caps.imageOutput;
  });
  const selected = available.find(({ id }) => id === defaultModel) ||
    available.find(({ capabilities }) => capabilities?.search === true) || available[0];
  return selected ? getModelUpstreamId("ag", selected.id).replace(/\([^()]+\)\s*$/, "") : null;
}

export function unionAntigravityModels(catalogs) {
  if (!catalogs.some(({ catalog }) => catalog)) return null;
  const models = new Map();
  for (const { connection, catalog } of catalogs) {
    for (const model of catalog?.models || []) {
      if (antigravityAccountAllows(connection, model.id, antigravityModelKey(model.id)) && !models.has(model.id)) {
        models.set(model.id, model);
      }
    }
  }
  return [...models.values()];
}
