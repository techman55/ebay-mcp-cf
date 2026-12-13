/**
 * eBay as the upstream identity provider: authorize URL, code exchange,
 * token refresh and the Commerce Identity getUser call.
 *
 * Every host is chosen from EBAY_API_ENV, so sandbox and production never mix.
 */
import {
  type ApiEnvironment,
  AUTHORIZE_ENDPOINTS,
  findApiEnvironmentByValue,
  IDENTITY_SCOPE,
  IDENTITY_USER_ENDPOINTS,
  TOKEN_ENDPOINTS,
  USER_AGENT,
} from "../constant/constants.js";

/**
 * What completeAuthorization() stores, encrypted, with the MCP grant.
 * Each tool call reads the token from here (this.props) and nowhere else.
 */
export interface EbayProps extends Record<string, unknown> {
  username: string;
  accessToken: string;
  refreshToken: string;
  /** eBay access token expiry, ms since epoch */
  expiresAt: number;
  /** eBay refresh token expiry, ms since epoch (eBay issues ~18-month refresh tokens) */
  refreshTokenExpiresAt?: number;
}

export interface EbayOAuthConfig {
  apiEnv: ApiEnvironment;
  clientId: string;
  clientSecret: string;
  ruName: string;
  scopes: string[];
}

export class EbayConfigError extends Error {
  constructor(public readonly missing: string[]) {
    super(`Server is missing configuration: ${missing.join(", ")}`);
    this.name = "EbayConfigError";
  }
}

/**
 * Error from eBay's token endpoint (or getUser)
 */
export class EbayTokenError extends Error {
  constructor(
    public readonly status: number,
    public readonly error: string,
    public readonly description: string,
  ) {
    super(`eBay token request failed (HTTP ${status}): ${error}${description ? ` - ${description}` : ""}`);
    this.name = "EbayTokenError";
  }
}

/**
 * Read and check the app credentials and settings
 */
export function getEbayConfig(env: Env): EbayOAuthConfig {
  const missing = (["EBAY_CLIENT_ID", "EBAY_CLIENT_SECRET", "EBAY_RUNAME", "COOKIE_ENCRYPTION_KEY"] as const)
    .filter(key => !env[key]);
  if (missing.length > 0) {
    throw new EbayConfigError(missing);
  }
  return {
    apiEnv: findApiEnvironmentByValue(env.EBAY_API_ENV),
    clientId: env.EBAY_CLIENT_ID,
    clientSecret: env.EBAY_CLIENT_SECRET,
    ruName: env.EBAY_RUNAME,
    scopes: parseScopes(env.EBAY_SCOPES),
  };
}

/**
 * Split EBAY_SCOPES on whitespace; always include the identity scope (needed for getUser)
 */
export function parseScopes(value: string | undefined): string[] {
  const scopes = (value ?? "").split(/\s+/).filter(Boolean);
  if (!scopes.includes(IDENTITY_SCOPE)) {
    scopes.push(IDENTITY_SCOPE);
  }
  return [...new Set(scopes)];
}

/**
 * eBay's authorize URL. redirect_uri is the RuName string, not a URL:
 * eBay looks up the RuName's "accepted URL" (https://<worker>/callback) itself.
 */
export function buildAuthorizeUrl(config: EbayOAuthConfig, state: string): string {
  const query = [
    ["client_id", config.clientId],
    ["redirect_uri", config.ruName],
    ["response_type", "code"],
    ["scope", config.scopes.join(" ")],
    ["state", state],
  ].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  return `${AUTHORIZE_ENDPOINTS[config.apiEnv]}?${query}`;
}

interface EbayTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  token_type?: string;
}

async function postTokenEndpoint(config: EbayOAuthConfig, body: URLSearchParams): Promise<EbayTokenResponse> {
  const response = await fetch(TOKEN_ENDPOINTS[config.apiEnv], {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Authorization": `Basic ${btoa(`${config.clientId}:${config.clientSecret}`)}`,
      "User-Agent": USER_AGENT,
    },
    body: body.toString(),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text);
  } catch {
    // non-JSON error page
  }
  if (!response.ok || typeof data.access_token !== "string") {
    throw new EbayTokenError(
      response.status,
      String(data.error ?? "token_error"),
      String(data.error_description ?? (response.ok ? "No access_token in response" : text.slice(0, 200))),
    );
  }
  return data as unknown as EbayTokenResponse;
}

/**
 * Exchange the authorization code from /callback for user tokens
 */
export async function exchangeCodeForTokens(config: EbayOAuthConfig, code: string, now = Date.now()) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: config.ruName,
  });
  const data = await postTokenEndpoint(config, body);
  if (!data.refresh_token) {
    throw new EbayTokenError(200, "token_error", "No refresh_token in response");
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: now + (data.expires_in || 7200) * 1000,
    refreshTokenExpiresAt: data.refresh_token_expires_in ? now + data.refresh_token_expires_in * 1000 : undefined,
  };
}

/**
 * Get a new access token with the refresh token.
 * Scope is left out on purpose: the new token inherits the grant's scopes.
 * eBay does not rotate refresh tokens, so the existing one stays valid.
 */
export async function refreshEbayAccessToken(config: EbayOAuthConfig, refreshToken: string, now = Date.now()) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  const data = await postTokenEndpoint(config, body);
  return {
    accessToken: data.access_token,
    expiresAt: now + (data.expires_in || 7200) * 1000,
    refreshToken: data.refresh_token,
  };
}

/**
 * Commerce Identity API getUser: who signed in
 */
export async function getEbayUser(config: EbayOAuthConfig, accessToken: string): Promise<{ username: string; userId?: string }> {
  const response = await fetch(IDENTITY_USER_ENDPOINTS[config.apiEnv], {
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Accept": "application/json",
      "User-Agent": USER_AGENT,
    },
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text);
  } catch {
    // non-JSON error page
  }
  if (!response.ok || typeof data.username !== "string" || !data.username) {
    throw new EbayTokenError(response.status, "get_user_failed",
      response.ok ? "getUser returned no username" : text.slice(0, 200));
  }
  return { username: data.username, userId: typeof data.userId === "string" ? data.userId : undefined };
}
