import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  refresh: vi.fn(),
  proxy: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.get,
  updateProviderConnection: mocks.update,
}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: mocks.proxy }));
vi.mock("open-sse/services/tokenRefresh/providers.js", async (original) => ({
  ...await original(),
  requestAntigravityTokenRefresh: mocks.refresh,
}));

import { withAntigravityOAuth } from "@/sse/services/antigravityOAuth.js";
import { selectConnectionsNeedingRefresh } from "@/sse/services/backgroundTokenRefresh.js";

const NOW = Date.parse("2026-11-27T12:00:00Z");
let stored;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.resetAllMocks();
  stored = {
    id: "test-account",
    provider: "antigravity",
    authType: "oauth",
    accessToken: "initial",
    refreshToken: "stored-grant",
    expiresAt: new Date(NOW + 301_000).toISOString(),
    providerSpecificData: { proxyPoolId: "test-proxy" },
  };
  mocks.get.mockImplementation(async () => ({ ...stored }));
  mocks.update.mockImplementation(async (_id, changes) => (stored = { ...stored, ...changes }));
  mocks.proxy.mockResolvedValue({ strictProxy: true });
  mocks.refresh.mockResolvedValue({ accessToken: "renewed", refreshToken: "rotated-grant", expiresIn: 3600 });
});

afterEach(() => vi.useRealTimers());

describe("Antigravity on-demand OAuth", () => {
  it("skips the scheduler and reuses a token before the five-minute boundary", async () => {
    expect(selectConnectionsNeedingRefresh([stored], NOW)).toEqual([]);
    expect(await withAntigravityOAuth(stored, async (current) => current.accessToken)).toBe("initial");
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("shares and persists a renewal at five minutes before either request runs", async () => {
    vi.setSystemTime(NOW + 1000);
    const request = async (current) => {
      expect(stored.accessToken).toBe(current.accessToken);
      expect(stored.refreshToken).toBe("rotated-grant");
      return current.expiresAt;
    };
    const results = await Promise.all([withAntigravityOAuth(stored, request), withAntigravityOAuth(stored, request)]);
    expect(results).toEqual(Array(2).fill(new Date(NOW + 3_601_000).toISOString()));
    expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith("stored-grant", { strictProxy: true });
  });

  it("renews an expired stored token on the first request", async () => {
    vi.setSystemTime(NOW + 400_000);
    expect(await withAntigravityOAuth({ id: stored.id }, async (current) => current.accessToken)).toBe("renewed");
  });

  it("keeps the existing refresh grant when Google supplies only an access token", async () => {
    vi.setSystemTime(NOW + 1000);
    mocks.refresh.mockResolvedValueOnce({ accessToken: "renewed", expiresIn: 3600 });
    await withAntigravityOAuth(stored, async () => ({ status: 200 }));
    expect(stored.refreshToken).toBe("stored-grant");
  });

  it("retries a 401 once and leaves a 403 alone", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ status: 401 })
      .mockResolvedValueOnce({ status: 401 })
      .mockResolvedValueOnce({ status: 403 });
    expect(await withAntigravityOAuth(stored, request)).toEqual({ status: 401 });
    expect(await withAntigravityOAuth(stored, request)).toEqual({ status: 403 });
    expect(request).toHaveBeenCalledTimes(3);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps a usable access token on transient failure and reports expired or revoked grants", async () => {
    vi.setSystemTime(NOW + 2000);
    mocks.refresh.mockResolvedValue({ error: "refresh_unavailable" });
    const request = vi.fn(async (current) => current.accessToken);
    expect(await withAntigravityOAuth(stored, request)).toBe("initial");
    vi.setSystemTime(NOW + 400_000);
    await expect(withAntigravityOAuth(stored, request)).rejects.toMatchObject({ status: 503 });
    mocks.refresh.mockResolvedValue({ error: "invalid_grant" });
    await expect(withAntigravityOAuth(stored, request)).rejects.toMatchObject({ status: 401 });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("reports a rejected scope as a reconnect error", async () => {
    vi.setSystemTime(NOW + 1000);
    mocks.refresh.mockResolvedValue({ error: "invalid_scope" });
    const request = vi.fn();
    await expect(withAntigravityOAuth(stored, request))
      .rejects.toMatchObject({ status: 401, message: expect.stringContaining("Reconnect") });
    expect(request).not.toHaveBeenCalled();
  });

});
