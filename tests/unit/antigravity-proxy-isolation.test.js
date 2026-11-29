import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  direct: vi.fn(),
  request: vi.fn(),
  createTransport: vi.fn(),
}));

vi.mock("open-sse/services/lazyRuntime.js", () => ({ loadRuntimeDep: mocks.load }));
vi.mock("undici", () => ({ fetch: mocks.direct }));

import {
  antigravityDirectFetch,
  antigravityOAuthDirectFetch,
  resetAntigravityTransports,
} from "open-sse/providers/antigravityClient.js";

afterEach(() => {
  resetAntigravityTransports();
  vi.resetAllMocks();
});

const target = "https://example.invalid/api";
const firstProxy = "http://account-one:first-password@proxy.invalid:8080";
const secondProxy = "http://account-two:second-password@proxy.invalid:8080";

it("refuses a proxied request when the native transport is missing", async () => {
  mocks.load.mockRejectedValue(new Error("native dependency unavailable"));
  await expect(antigravityDirectFetch(target, {}, firstProxy)).rejects.toThrow(/requires its native runtime/);
  await expect(antigravityOAuthDirectFetch(target, {}, firstProxy)).rejects.toThrow(/requires its native runtime/);
  expect(mocks.direct).not.toHaveBeenCalled();
});

it("shares a transport only for the same authenticated proxy", async () => {
  mocks.createTransport.mockImplementation(({ proxy }) => ({ proxy }));
  mocks.request.mockImplementation(async () => new Response("ok"));
  mocks.load.mockResolvedValue({ createTransport: mocks.createTransport, fetch: mocks.request });

  await antigravityDirectFetch(target, {}, firstProxy);
  await antigravityDirectFetch(target, {}, secondProxy);
  await antigravityOAuthDirectFetch(target, {}, firstProxy);

  expect(mocks.createTransport.mock.calls.map(([options]) => options.proxy)).toEqual([firstProxy, secondProxy]);
  expect(mocks.request.mock.calls.map(([, options]) => options.transport.proxy))
    .toEqual([firstProxy, secondProxy, firstProxy]);
});
