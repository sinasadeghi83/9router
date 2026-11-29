import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { getRefreshLeadMs } from "open-sse/services/tokenRefresh.js";
import { getCredentialExpiryMs } from "open-sse/services/oauthCredentialManager.js";
import { requestAntigravityTokenRefresh } from "open-sse/services/tokenRefresh/providers.js";
import { createErrorResult } from "open-sse/utils/error.js";

// Route bundles share in-flight refreshes in the same server process.
const pendingRefreshes = (globalThis[Symbol.for("9router.antigravityRefreshes")] ??= new Map());

export class AntigravityOAuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readCurrent(connection, id) {
  const stored = id ? await getProviderConnectionById(id) : null;
  if (!stored && id) throw new AntigravityOAuthError(401, "Antigravity connection is no longer available.");
  if (!stored) return connection;
  return {
    ...connection,
    accessToken: stored.accessToken,
    refreshToken: stored.refreshToken,
    expiresAt: stored.expiresAt || stored.tokenExpiresAt,
    expiresIn: stored.expiresIn,
    lastRefreshAt: stored.lastRefreshAt,
    projectId: stored.projectId || connection.projectId,
  };
}

async function renew(connection, id, rejectedToken, proxyOptions) {
  const current = await readCurrent(connection, id);
  const now = Date.now();
  const expiry = getCredentialExpiryMs(current);
  const usable = current.accessToken && (expiry === null || expiry > now);
  const fresh = usable && expiry !== null && expiry - now > getRefreshLeadMs("antigravity");
  if (fresh && (!rejectedToken || current.accessToken !== rejectedToken)) return current;
  if (!current.refreshToken) {
    if (usable && !rejectedToken) return current;
    throw new AntigravityOAuthError(401, "Antigravity credentials expired. Reconnect the account.");
  }

  const proxy = proxyOptions ?? await resolveConnectionProxyConfig(current.providerSpecificData || {});
  const result = await requestAntigravityTokenRefresh(current.refreshToken, proxy);
  if (id) {
    // A reconnect may have replaced the grant while the token request was in flight.
    const latest = await readCurrent(connection, id);
    if (latest.refreshToken !== current.refreshToken || latest.accessToken !== current.accessToken) return latest;
  }
  if (result.error === "invalid_grant") {
    throw new AntigravityOAuthError(401, "Google rejected the Antigravity refresh token. Reconnect the account.");
  }
  if (result.error === "invalid_scope") {
    throw new AntigravityOAuthError(401, "Google rejected the Antigravity OAuth scope. Reconnect the account.");
  }
  if (!result.accessToken) {
    if (usable && expiry !== null && expiry > Date.now() && !rejectedToken) return current;
    throw new AntigravityOAuthError(503, "Antigravity token renewal is temporarily unavailable. Try again.");
  }

  const updatedAt = Date.now();
  const updates = {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken || current.refreshToken,
    expiresIn: result.expiresIn,
    expiresAt: new Date(updatedAt + result.expiresIn * 1000).toISOString(),
    lastRefreshAt: new Date(updatedAt).toISOString(),
  };
  if (!id) return { ...current, ...updates };
  const saved = await updateProviderConnection(id, updates, { expectedOAuthCredentials: current });
  if (!saved) throw new AntigravityOAuthError(503, "Could not save renewed Antigravity credentials. Try again.");
  return {
    ...current,
    accessToken: saved.accessToken,
    refreshToken: saved.refreshToken,
    expiresAt: saved.expiresAt,
    expiresIn: saved.expiresIn,
    lastRefreshAt: saved.lastRefreshAt,
  };
}

async function ensureCredentials(connection, rejectedToken, proxyOptions) {
  const id = connection.connectionId || connection.id;
  if (!id) return renew(connection, null, rejectedToken, proxyOptions);
  const inFlight = pendingRefreshes.get(id);
  if (inFlight) {
    const current = await inFlight.promise;
    if (rejectedToken && inFlight.rejectedToken !== rejectedToken && current.accessToken === rejectedToken) {
      return ensureCredentials(current, rejectedToken, proxyOptions);
    }
    return current;
  }
  const pending = renew(connection, id, rejectedToken, proxyOptions);
  pendingRefreshes.set(id, { promise: pending, rejectedToken });
  try {
    return await pending;
  } finally {
    pendingRefreshes.delete(id);
  }
}

export async function withAntigravityOAuth(connection, operation, {
  statusOf = (result) => result?.status,
  proxyOptions,
} = {}) {
  const current = await ensureCredentials(connection, null, proxyOptions);
  const managed = { ...current, managedAntigravityOAuth: true };
  const result = await operation(managed);
  // A proactively renewed token gets only one upstream attempt.
  const usedNewerToken = current.accessToken !== connection.accessToken ||
    (current.lastRefreshAt && current.lastRefreshAt !== connection.lastRefreshAt);
  if (statusOf(result, managed) !== 401 || usedNewerToken || !current.refreshToken) return result;
  const refreshed = await ensureCredentials(current, current.accessToken, proxyOptions);
  return operation({ ...refreshed, managedAntigravityOAuth: true });
}

export async function runAntigravityRequest(connection, operation, options) {
  try {
    return await withAntigravityOAuth(connection, operation, options);
  } catch (error) {
    if (!(error instanceof AntigravityOAuthError)) throw error;
    return createErrorResult(error.status, error.message);
  }
}
