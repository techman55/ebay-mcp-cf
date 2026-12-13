/**
 * Default (non-API) handler: the approval page at /authorize and eBay's redirect to /callback.
 *
 * Flow:
 *   GET  /authorize  parse the MCP auth request, show the approval page (skipped if remembered)
 *   POST /authorize  user approved: store the request server-side, redirect to eBay with a
 *                    single-use, browser-bound state (beginUpstream)
 *   GET  /callback   recover the request from state (finishUpstream), exchange eBay's code,
 *                    look up the eBay username, completeAuthorization()
 */
import {
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError,
  type AuthRequest,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { findApiEnvironmentByValue, writesAllowed } from "../constant/constants.js";
import { logger } from "../helper/logger.js";
import {
  buildAuthorizeUrl,
  EbayConfigError,
  exchangeCodeForTokens,
  getEbayConfig,
  getEbayUser,
  type EbayOAuthConfig,
  type EbayProps,
} from "./ebay-oauth.js";
import { consentPage, homePage, messagePage, privacyPage } from "./pages.js";

type EnvWithOAuth = Env & { OAUTH_PROVIDER: OAuthHelpers };

const REMEMBER_CONSENT_SECONDS = 30 * 24 * 60 * 60;

function remember(env: Env) {
  return { secret: env.COOKIE_ENCRYPTION_KEY, maxAgeSeconds: REMEMBER_CONSENT_SECONDS };
}

/** Redirect to eBay's sign-in with a state that carries (a handle to) the approved MCP request */
async function redirectToEbay(oauth: OAuthHelpers, config: EbayOAuthConfig, request: AuthRequest, headers?: Headers): Promise<Response> {
  const upstream = await oauth.beginUpstream(request, { headers });
  upstream.headers.set("Location", buildAuthorizeUrl(config, upstream.state));
  upstream.headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers: upstream.headers });
}

async function handleAuthorizeGet(req: Request, env: EnvWithOAuth, config: EbayOAuthConfig): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(req);

  if (await oauth.isConsentRemembered(req, authRequest, remember(env))) {
    return redirectToEbay(oauth, config, authRequest);
  }

  const details = await oauth.describeConsent(authRequest); // first: a failed lookup leaves nothing in KV
  const consent = await oauth.beginConsent(authRequest);
  consent.headers.set("Content-Type", "text/html; charset=utf-8");
  const allowWrites = writesAllowed(config.apiEnv, env.EBAY_ALLOW_WRITES);
  return new Response(consentPage(details, consent.handle, config.apiEnv, config.scopes, allowWrites), { headers: consent.headers });
}

async function handleAuthorizePost(req: Request, env: EnvWithOAuth, config: EbayOAuthConfig): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await req.formData();
  const handle = String(form.get("handle") ?? "");

  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }

  const approved = await oauth.approveConsent(req, handle, { remember: remember(env) });
  return redirectToEbay(oauth, config, approved.request, approved.headers);
}

async function handleCallback(req: Request, env: EnvWithOAuth, config: EbayOAuthConfig): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const url = new URL(req.url);

  // "Not now" on eBay's consent screen sends the user to the declined URL, possibly without state
  if (!url.searchParams.get("code") && !url.searchParams.get("state")) {
    return messagePage("eBay sign-in cancelled", "You didn't grant access on eBay, so nothing was connected. Close this window, and connect again from your app if you change your mind.", 200);
  }

  // Validates the state and its browser-binding cookie; single use
  const { request: original, headers } = await oauth.finishUpstream(req);

  const code = url.searchParams.get("code");
  if (!code || url.searchParams.get("error")) {
    headers.set("Location", authorizationErrorRedirect(original, "access_denied", "eBay sign-in was declined"));
    return new Response(null, { status: 302, headers });
  }

  let props: EbayProps;
  try {
    const tokens = await exchangeCodeForTokens(config, code);
    const user = await getEbayUser(config, tokens.accessToken);
    props = { username: user.username, ...tokens };
  } catch (error) {
    logger.error("eBay code exchange or getUser failed", error);
    headers.set("Location", authorizationErrorRedirect(original, "server_error", "Could not complete eBay sign-in"));
    return new Response(null, { status: 302, headers });
  }

  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: props.username,
    metadata: { label: props.username, apiEnv: config.apiEnv },
    scope: original.scope,
    props,
  });
  logger.info(`eBay user ${props.username} connected (${config.apiEnv})`);
  headers.set("Location", redirectTo);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers });
}

export const ebayAuthHandler: ExportedHandler<Env> = {
  async fetch(req, env) {
    const url = new URL(req.url);
    const envWithOAuth = env as EnvWithOAuth;

    if (url.pathname === "/" && req.method === "GET") {
      return homePage(url.origin, findApiEnvironmentByValue(env.EBAY_API_ENV));
    }
    if (url.pathname === "/privacy" && req.method === "GET") {
      return privacyPage(url.origin);
    }

    const isAuthorize = url.pathname === "/authorize" && (req.method === "GET" || req.method === "POST");
    const isCallback = url.pathname === "/callback" && req.method === "GET";
    if (!isAuthorize && !isCallback) {
      return new Response("Not found", { status: 404 });
    }

    let config: EbayOAuthConfig;
    try {
      config = getEbayConfig(env);
    } catch (error) {
      if (error instanceof EbayConfigError) {
        logger.error(error.message);
        return messagePage("Server not configured", "This eBay MCP server is missing its eBay app credentials. Ask its owner to set the Worker secrets.", 500);
      }
      throw error;
    }

    try {
      if (isCallback) {return await handleCallback(req, envWithOAuth, config);}
      if (req.method === "POST") {return await handleAuthorizePost(req, envWithOAuth, config);}
      return await handleAuthorizeGet(req, envWithOAuth, config);
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) {
        return Response.redirect(error.redirectTo, 302);
      }
      if (error instanceof AuthorizationError) {
        const message = isCallback
          ? "This sign-in link has expired, was already used, or was opened in a different browser. Go back to your app and connect again."
          : error.description;
        return messagePage(isCallback ? "Sign-in could not be completed" : "Invalid request", message);
      }
      if (error instanceof CimdFetchError) {
        return messagePage("Invalid request", "This app could not be verified.");
      }
      throw error;
    }
  },
};
