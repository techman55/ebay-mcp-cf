import { describe, it, expect, vi, afterEach } from "vitest";
import {
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  getEbayConfig,
  getEbayUser,
  parseScopes,
  refreshEbayAccessToken,
  EbayConfigError,
  EbayTokenError,
  type EbayOAuthConfig,
} from "../auth/ebay-oauth.js";
import { ApiEnvironment, IDENTITY_SCOPE } from "../constant/constants.js";

const baseEnv = {
  EBAY_CLIENT_ID: "client-id",
  EBAY_CLIENT_SECRET: "client-secret",
  EBAY_RUNAME: "My_App-MyApp-PRD-abc123",
  COOKIE_ENCRYPTION_KEY: "x".repeat(64),
  EBAY_API_ENV: "production",
  EBAY_SCOPES: "https://api.ebay.com/oauth/api_scope",
} as unknown as Env;

function config(apiEnv: ApiEnvironment): EbayOAuthConfig {
  return { ...getEbayConfig(baseEnv), apiEnv };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getEbayConfig", () => {
  it("reports every missing secret", () => {
    expect(() => getEbayConfig({ EBAY_API_ENV: "production" } as unknown as Env)).toThrowError(EbayConfigError);
    try {
      getEbayConfig({ EBAY_CLIENT_ID: "a" } as unknown as Env);
    } catch (e) {
      expect((e as EbayConfigError).missing).toEqual(["EBAY_CLIENT_SECRET", "EBAY_RUNAME", "COOKIE_ENCRYPTION_KEY"]);
    }
  });

  it("defaults unknown EBAY_API_ENV to production", () => {
    expect(getEbayConfig({ ...baseEnv, EBAY_API_ENV: "prod" } as unknown as Env).apiEnv).toBe(ApiEnvironment.PRODUCTION);
    expect(getEbayConfig({ ...baseEnv, EBAY_API_ENV: "SANDBOX" } as unknown as Env).apiEnv).toBe(ApiEnvironment.SANDBOX);
  });
});

describe("parseScopes", () => {
  it("always includes the identity scope, once", () => {
    expect(parseScopes("a  b\nc")).toEqual(["a", "b", "c", IDENTITY_SCOPE]);
    expect(parseScopes(`${IDENTITY_SCOPE} a ${IDENTITY_SCOPE}`)).toEqual([IDENTITY_SCOPE, "a"]);
    expect(parseScopes(undefined)).toEqual([IDENTITY_SCOPE]);
  });
});

describe("buildAuthorizeUrl", () => {
  it("uses the auth host for the environment and the RuName as redirect_uri", () => {
    const prod = new URL(buildAuthorizeUrl(config(ApiEnvironment.PRODUCTION), "st"));
    expect(prod.origin + prod.pathname).toBe("https://auth.ebay.com/oauth2/authorize");
    expect(prod.searchParams.get("redirect_uri")).toBe("My_App-MyApp-PRD-abc123");
    expect(prod.searchParams.get("response_type")).toBe("code");
    expect(prod.searchParams.get("client_id")).toBe("client-id");
    expect(prod.searchParams.get("state")).toBe("st");
    expect(prod.searchParams.get("scope")).toBe(`https://api.ebay.com/oauth/api_scope ${IDENTITY_SCOPE}`);
    // spaces encoded as %20, not +
    expect(prod.search).not.toContain("+");

    const sb = new URL(buildAuthorizeUrl(config(ApiEnvironment.SANDBOX), "st"));
    expect(sb.host).toBe("auth.sandbox.ebay.com");
  });
});

describe("token endpoint", () => {
  it("exchanges a code with Basic auth against the environment's token host", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse({
      access_token: "at", expires_in: 7200, refresh_token: "rt", refresh_token_expires_in: 47304000,
    }));
    vi.stubGlobal("fetch", fetchMock);

    const tokens = await exchangeCodeForTokens(config(ApiEnvironment.SANDBOX), "v^1.1#code", 1_000_000);
    expect(tokens).toEqual({ accessToken: "at", refreshToken: "rt", expiresAt: 1_000_000 + 7_200_000, refreshTokenExpiresAt: 1_000_000 + 47_304_000_000 });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.sandbox.ebay.com/identity/v1/oauth2/token");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${btoa("client-id:client-secret")}`);
    const body = new URLSearchParams(String(init.body));
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("v^1.1#code");
    expect(body.get("redirect_uri")).toBe("My_App-MyApp-PRD-abc123");
  });

  it("refreshes with grant_type=refresh_token and surfaces invalid_grant", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ access_token: "at2", expires_in: 7200 }));
    vi.stubGlobal("fetch", fetchMock);
    const refreshed = await refreshEbayAccessToken(config(ApiEnvironment.PRODUCTION), "rt", 0);
    expect(refreshed.accessToken).toBe("at2");
    expect(refreshed.refreshToken).toBeUndefined();
    const body = new URLSearchParams(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("rt");

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "invalid_grant", error_description: "revoked" }, 400)));
    await expect(refreshEbayAccessToken(config(ApiEnvironment.PRODUCTION), "rt")).rejects.toMatchObject({
      name: "EbayTokenError", status: 400, error: "invalid_grant",
    });
  });
});

describe("getEbayUser", () => {
  it("calls Commerce Identity on the apiz host for the environment", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse({ username: "seller_a", userId: "u1" }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await getEbayUser(config(ApiEnvironment.PRODUCTION), "tok")).toEqual({ username: "seller_a", userId: "u1" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://apiz.ebay.com/commerce/identity/v1/user/");
    expect((fetchMock.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe("Bearer tok");

    await getEbayUser(config(ApiEnvironment.SANDBOX), "tok");
    expect(fetchMock.mock.calls[1][0]).toBe("https://apiz.sandbox.ebay.com/commerce/identity/v1/user/");
  });

  it("fails without a username", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, 200)));
    await expect(getEbayUser(config(ApiEnvironment.PRODUCTION), "tok")).rejects.toBeInstanceOf(EbayTokenError);
  });
});
