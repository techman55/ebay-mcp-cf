/**
 * Per-session context passed into every tool.
 *
 * Replaces the old module-level token manager: on Workers, module state is
 * shared by every request in an isolate, so a global token would leak between
 * users. Each MCP session builds its own context from its OAuth props.
 */
import { type ApiEnvironment } from "../constant/constants.js";

export interface EbayContext {
  /** sandbox | production, from EBAY_API_ENV */
  apiEnv: ApiEnvironment;
  /** Whether write calls (non-GET REST, GraphQL mutations) are allowed: always in sandbox, in production only with EBAY_ALLOW_WRITES="true" */
  allowWrites: boolean;
  /** The signed-in user's eBay access token (from this.props). Throws EbayReauthError if missing. */
  getAccessToken(): string;
}

/**
 * Raised when eBay rejects the user's token (HTTP 401) or the session has no token.
 * Tools turn it into a "reconnect" message instead of crashing.
 */
export class EbayReauthError extends Error {
  constructor(message = "eBay authorization is missing, expired or revoked.") {
    super(message);
    this.name = "EbayReauthError";
  }
}

export const REAUTH_TOOL_MESSAGE =
  "Your eBay authorization has expired or been revoked (eBay returned 401 Unauthorized). " +
  "Reconnect this connector to sign in to eBay again: in claude.ai open Settings > Connectors, " +
  "choose this eBay connector and click Disconnect, then Connect. Other MCP clients: remove and re-add " +
  "the server, or use its re-authenticate option.";

/**
 * Raised when one of eBay's hosted discovery/validation endpoints (which only
 * exist on production api.ebay.com) rejects the token, e.g. a sandbox token.
 */
export class DiscoveryUnavailableError extends Error {
  constructor(public readonly status: number) {
    super(`eBay's API discovery service rejected this token (HTTP ${status}). ` +
      "The discovery and validation endpoints only exist on production api.ebay.com and may not accept sandbox tokens.");
    this.name = "DiscoveryUnavailableError";
  }
}
