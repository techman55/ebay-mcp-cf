/**
 * tokenExchangeCallback: keeps the MCP token's lifetime inside the eBay token's,
 * and refreshes the eBay access token when the MCP client refreshes.
 */
import { OAuthError, type TokenExchangeCallbackOptions, type TokenExchangeCallbackResult } from "@cloudflare/workers-oauth-provider";
import { EBAY_TOKEN_REFRESH_MARGIN_SECONDS } from "../constant/constants.js";
import { EbayTokenError, getEbayConfig, refreshEbayAccessToken, type EbayProps } from "./ebay-oauth.js";
import { logger } from "../helper/logger.js";

/** Refresh the eBay token on an MCP refresh if it has less than this long left. */
const DEFAULT_REFRESH_THRESHOLD_SECONDS = 15 * 60;
const MIN_ACCESS_TOKEN_TTL_SECONDS = 60;

function optionalInt(value: string | undefined): number | undefined {
  if (!value) {return undefined;}
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * MCP access token TTL: eBay's remaining lifetime minus a margin, so the MCP token
 * always expires (and gets refreshed) before the eBay token does.
 * MCP_ACCESS_TOKEN_TTL_SECONDS (optional, for testing) caps it lower.
 */
export function computeAccessTokenTTL(expiresAt: number, env: Env, now = Date.now()): number {
  const remaining = Math.floor((expiresAt - now) / 1000) - EBAY_TOKEN_REFRESH_MARGIN_SECONDS;
  let ttl = Math.max(MIN_ACCESS_TOKEN_TTL_SECONDS, remaining);
  const cap = optionalInt(env.MCP_ACCESS_TOKEN_TTL_SECONDS);
  if (cap !== undefined) {
    ttl = Math.min(ttl, Math.max(MIN_ACCESS_TOKEN_TTL_SECONDS, cap));
  }
  return ttl;
}

export async function tokenExchangeCallback(
  options: TokenExchangeCallbackOptions<Env>,
): Promise<TokenExchangeCallbackResult | void> {
  const { env, grantType } = options;
  const props = options.props as EbayProps;
  const now = Date.now();

  if (grantType === "authorization_code") {
    // First MCP token: match eBay's lifetimes
    const refreshTokenTTL = props.refreshTokenExpiresAt
      ? Math.max(60, Math.floor((props.refreshTokenExpiresAt - now) / 1000))
      : undefined;
    return {
      accessTokenTTL: computeAccessTokenTTL(props.expiresAt, env, now),
      ...(refreshTokenTTL ? { refreshTokenTTL } : {}),
    };
  }

  if (grantType !== "refresh_token") {
    return;
  }

  const threshold = optionalInt(env.EBAY_REFRESH_THRESHOLD_SECONDS) ?? DEFAULT_REFRESH_THRESHOLD_SECONDS;
  if (props.expiresAt - now > threshold * 1000) {
    // eBay token still has plenty of life: keep it, shorten the MCP token to fit
    return { accessTokenTTL: computeAccessTokenTTL(props.expiresAt, env, now) };
  }

  try {
    const refreshed = await refreshEbayAccessToken(getEbayConfig(env), props.refreshToken, now);
    const newProps: EbayProps = {
      ...props,
      accessToken: refreshed.accessToken,
      expiresAt: refreshed.expiresAt,
      refreshToken: refreshed.refreshToken ?? props.refreshToken,
    };
    logger.info(`Refreshed eBay access token for ${props.username}`);
    return { newProps, accessTokenTTL: computeAccessTokenTTL(newProps.expiresAt, env, now) };
  } catch (error) {
    if (error instanceof EbayTokenError && (error.error === "invalid_grant" || error.status === 401)) {
      // Revoked at eBay or refresh token expired: revoke this grant so the client signs in again
      logger.warn(`eBay refresh rejected for ${props.username}: ${error.message}`);
      throw new OAuthError("invalid_grant", {
        description: "eBay authorization was revoked or has expired. Reconnect to sign in to eBay again.",
      });
    }
    logger.error(`eBay refresh failed for ${props.username}`, error);
    throw new OAuthError("temporarily_unavailable", {
      description: "Could not refresh the eBay token. Try again shortly.",
      statusCode: 503,
    });
  }
}
