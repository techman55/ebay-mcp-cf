import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

// The real package imports cloudflare:workers, which Node can't load
vi.mock("@cloudflare/workers-oauth-provider", () => ({
  OAuthError: class OAuthError extends Error {
    constructor(public code: string, public options: { description: string; statusCode?: number }) {
      super(options.description);
    }
  },
}));

import { computeAccessTokenTTL, tokenExchangeCallback } from "../auth/token-exchange.js";
import { type EbayProps } from "../auth/ebay-oauth.js";

const NOW = 1_800_000_000_000;
const env = {
  EBAY_CLIENT_ID: "id",
  EBAY_CLIENT_SECRET: "secret",
  EBAY_RUNAME: "runame",
  COOKIE_ENCRYPTION_KEY: "k".repeat(64),
  EBAY_API_ENV: "sandbox",
  EBAY_SCOPES: "",
} as unknown as Env;

function props(expiresInSeconds: number): EbayProps {
  return {
    username: "seller_a",
    accessToken: "old-token",
    refreshToken: "refresh-a",
    expiresAt: NOW + expiresInSeconds * 1000,
    refreshTokenExpiresAt: NOW + 47_304_000 * 1000,
  };
}

function callback(grantType: string, p: EbayProps, e: Env = env) {
  return tokenExchangeCallback({ grantType, props: p, env: e } as unknown as Parameters<typeof tokenExchangeCallback>[0]);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("computeAccessTokenTTL", () => {
  it("is eBay's remaining lifetime minus a 5-minute margin", () => {
    expect(computeAccessTokenTTL(NOW + 7200_000, env, NOW)).toBe(6900);
  });
  it("never goes below 60s", () => {
    expect(computeAccessTokenTTL(NOW + 10_000, env, NOW)).toBe(60);
  });
  it("can be capped with MCP_ACCESS_TOKEN_TTL_SECONDS", () => {
    const capped = { ...env, MCP_ACCESS_TOKEN_TTL_SECONDS: "90" } as Env;
    expect(computeAccessTokenTTL(NOW + 7200_000, capped, NOW)).toBe(90);
  });
});

describe("tokenExchangeCallback", () => {
  it("sets the first token's TTL inside eBay's expiry, and the grant to the refresh token's lifetime", async () => {
    const result = await callback("authorization_code", props(7200));
    expect(result).toEqual({ accessTokenTTL: 6900, refreshTokenTTL: 47_304_000 });
  });

  it("keeps the eBay token when it has plenty of life left", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await callback("refresh_token", props(3600));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({ accessTokenTTL: 3300 });
  });

  it("refreshes the eBay token when it is close to expiry and returns new props", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      new Response(JSON.stringify({ access_token: "new-token", expires_in: 7200 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await callback("refresh_token", props(600));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.sandbox.ebay.com/identity/v1/oauth2/token");
    expect(result).toEqual({
      newProps: { ...props(600), accessToken: "new-token", expiresAt: NOW + 7200_000 },
      accessTokenTTL: 6900,
    });
  });

  it("refreshes an already-expired token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ access_token: "new-token", expires_in: 7200 }))));
    const result = await callback("refresh_token", props(-100));
    expect((result as { newProps: EbayProps }).newProps.accessToken).toBe("new-token");
  });

  it("revokes the grant (invalid_grant) when eBay rejects the refresh token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid refresh token" }), { status: 400 })));
    await expect(callback("refresh_token", props(60))).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("reports a transient failure without revoking", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("upstream down", { status: 503 })));
    await expect(callback("refresh_token", props(60))).rejects.toMatchObject({ code: "temporarily_unavailable" });
  });

  it("honours EBAY_REFRESH_THRESHOLD_SECONDS", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ access_token: "new-token", expires_in: 7200 })));
    vi.stubGlobal("fetch", fetchMock);
    await callback("refresh_token", props(3600), { ...env, EBAY_REFRESH_THRESHOLD_SECONDS: "7200" } as Env);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
