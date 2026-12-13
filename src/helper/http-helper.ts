/**
 * Helper functions for HTTP requests (fetch-based; axios's Node adapter does not run reliably on Workers)
 */
import { APIZ_DOMAIN_NAME, ApiEnvironment, DOMAIN_NAME, USER_AGENT } from "../constant/constants.js";
import { DiscoveryUnavailableError, EbayReauthError, REAUTH_TOOL_MESSAGE, type EbayContext } from "./ebay-context.js";
import { logger } from "./logger.js";
const REQUEST_TIMEOUT_MS = 30_000;

export interface HttpRequestConfig {
  url: string;
  method: string;
  headers?: Record<string, string>;
  params?: Record<string, unknown>;
  data?: unknown;
}

export interface HttpResponse<T = any> {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  data: T;
}

/**
 * Non-2xx response from eBay
 */
export class EbayHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly statusText: string,
    public readonly data: unknown,
    public readonly url: string,
  ) {
    super(`Request failed with status code ${status}`);
    this.name = "EbayHttpError";
  }
}

/**
 * Format an HTTP error message for consistent error output
 */
export function formatHttpError(error: unknown): string {
  if (error instanceof EbayHttpError && error.data !== undefined && error.data !== "") {
    return typeof error.data === "string" ? error.data : JSON.stringify(error.data, null, 2);
  }
  return `Error in invokeAPI tool: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Standard tool result for a failure. A 401 from eBay becomes a clear "reconnect" message.
 */
export function toolErrorResult(error: unknown, text: string) {
  if (error instanceof EbayReauthError) {
    return { content: [{ type: "text" as const, text: REAUTH_TOOL_MESSAGE }], isError: true };
  }
  return { content: [{ type: "text" as const, text }], isError: true };
}

/**
 * Build headers from input headers and fill with default headers.
 * (No manual Host header: fetch derives it from the URL.)
 */
export function buildHeadersFromInput(ctx: EbayContext, inputHeaders: Record<string, string[]> | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  if (inputHeaders) {
    for (const [key, value] of Object.entries(inputHeaders)) {
      headers[key] = Array.isArray(value) ? value[0] : value;
    }
  }
  // Add default headers (overrides any caller-supplied Authorization)
  fillDefaultHeaderInfo(ctx, headers);
  return headers;
}

export function fillDefaultHeaderInfo(ctx: EbayContext, headers: Record<string, string>): void {
  // Drop any caller-supplied Host/Authorization variants regardless of case
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === "host" || lower === "authorization") {delete headers[key];}
  }
  headers["User-Agent"] = USER_AGENT;
  headers["Authorization"] = `Bearer ${ctx.getAccessToken()}`;
  headers["Content-Type"] = headers["Content-Type"] || "application/json";
}

/**
 * Build final URL by replacing path variables with their values
 */
export function buildFinalUrl(url: string, urlVariables: Record<string, unknown> | undefined): string {
  if (urlVariables) {
    for (const [key, value] of Object.entries(urlVariables)) {
      url = url.replace(new RegExp(`%7B${escapeRegExp(key)}%7D`, "g"), encodeURIComponent(String(value)));
    }
  }
  return url;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace url domain name by environment, and force https.
 * The user's token must only ever go to eBay API hosts: apiz.* URLs keep the apiz host
 * for the current environment, everything else is pinned to api.(sandbox.)ebay.com.
 */
export function replaceDomainNameByEnvironment(url: string, apiEnv: ApiEnvironment): string {
  const urlObj = new URL(url);
  const isApiz = Object.values(APIZ_DOMAIN_NAME).includes(urlObj.hostname);
  urlObj.protocol = "https:";
  urlObj.port = "";
  urlObj.username = "";
  urlObj.password = "";
  urlObj.hostname = isApiz ? APIZ_DOMAIN_NAME[apiEnv] : DOMAIN_NAME[apiEnv];
  return urlObj.toString();
}

/**
 * Append query params to a URL (axios-style: skips undefined/null, repeats arrays)
 */
export function appendParams(url: string, params?: Record<string, unknown>): string {
  if (!params) {return url;}
  const urlObj = new URL(url);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) {continue;}
    if (Array.isArray(value)) {
      value.forEach(v => urlObj.searchParams.append(key, String(v)));
    } else if (typeof value === "object") {
      urlObj.searchParams.append(key, JSON.stringify(value));
    } else {
      urlObj.searchParams.append(key, String(value));
    }
  }
  return urlObj.toString();
}

/**
 * Make an HTTP request to eBay.
 *
 * There is no refresh-and-retry on 401 any more: the token belongs to the user's MCP
 * session and is refreshed when the MCP client refreshes its own token. A 401 here means
 * the eBay grant was revoked or has expired, so it raises EbayReauthError.
 *
 * @param discovery - true for eBay's hosted discovery/validation endpoints (production-only);
 *                    in sandbox, a 401 from them raises DiscoveryUnavailableError instead.
 */
export async function makeEbayRequest(
  ctx: EbayContext,
  config: HttpRequestConfig,
  options: { discovery?: boolean } = {},
): Promise<HttpResponse> {
  const method = config.method.toUpperCase();
  const url = appendParams(config.url, config.params);
  const hasBody = config.data !== undefined && config.data !== null && method !== "GET" && method !== "HEAD";

  const response = await fetch(url, {
    method,
    headers: config.headers,
    body: hasBody ? (typeof config.data === "string" ? config.data : JSON.stringify(config.data)) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const text = await response.text();
  const data = parseBody(text);
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => { headers[key] = value; });

  if (!response.ok) {
    if (response.status === 401) {
      if (options.discovery && ctx.apiEnv === ApiEnvironment.SANDBOX) {
        throw new DiscoveryUnavailableError(response.status);
      }
      logger.warn(`eBay returned 401 for ${method} ${new URL(url).pathname}`);
      throw new EbayReauthError();
    }
    throw new EbayHttpError(response.status, response.statusText, data, url);
  }

  return { status: response.status, statusText: response.statusText, headers, data };
}

/**
 * Like axios: try JSON, fall back to the raw text
 */
function parseBody(text: string): unknown {
  if (text === "") {return "";}
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
