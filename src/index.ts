/**
 * eBay API MCP server on Cloudflare Workers.
 *
 *   /mcp                         MCP over streamable HTTP (needs an OAuth access token)
 *   /authorize, /callback        eBay sign-in (src/auth/auth-handler.ts)
 *   /token, /register            OAuth token endpoint and dynamic client registration
 *   /.well-known/...             OAuth discovery metadata
 *
 * The Worker holds only app credentials. Each user's eBay tokens live, encrypted, in their
 * own OAuth grant and reach the tools as this.props.
 */
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { EbayMCP } from "./mcp-agent.js";
import { ebayAuthHandler } from "./auth/auth-handler.js";
import { tokenExchangeCallback } from "./auth/token-exchange.js";
import { type EbayProps } from "./auth/ebay-oauth.js";
import { logger } from "./helper/logger.js";

export { EbayMCP };

const MCP_ROUTE = "/mcp";
const mcpHandler = EbayMCP.serve(MCP_ROUTE);

/** Matches eBay's ~18-month refresh tokens, so clients aren't silently dropped after 90 days */
const CLIENT_REGISTRATION_TTL_SECONDS = 547 * 24 * 60 * 60;

/**
 * API handler: runs only after OAuthProvider has validated the bearer token.
 * Pushes the token's props into an existing session before handing over (see EbayMCP.syncProps).
 */
const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props?: EbayProps }).props;
    const sessionId = request.headers.get("mcp-session-id");
    if (sessionId && props?.accessToken) {
      try {
        // Same Durable Object name EbayMCP.serve() uses for a streamable-http session
        const stub = env.MCP_OBJECT.get(env.MCP_OBJECT.idFromName(`streamable-http:${sessionId}`));
        await stub.syncProps(props);
      } catch (error) {
        logger.warn("Could not sync session props", error instanceof Error ? error.message : String(error));
      }
    }
    return mcpHandler.fetch(request, env, ctx);
  },
};

/**
 * OAuthProvider needs the canonical resource URL up front, which depends on the hostname
 * the Worker is reached on (workers.dev, a custom domain, or localhost under wrangler dev).
 * Build one per origin, lazily.
 */
const providers = new Map<string, OAuthProvider<Env>>();

function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: MCP_ROUTE,
      apiHandler,
      defaultHandler: ebayAuthHandler,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      // Clients can register dynamically (RFC 7591) or identify with a metadata document URL (CIMD)
      clientRegistrationEndpoint: "/register",
      clientRegistrationTTL: CLIENT_REGISTRATION_TTL_SECONDS,
      clientIdMetadataDocumentEnabled: true,
      resourceMetadata: {
        resource: `${origin}${MCP_ROUTE}`,
        authorization_servers: [origin],
        resource_name: "eBay API",
      },
      tokenExchangeCallback,
    });
    providers.set(origin, provider);
  }
  return provider;
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol === "http:" && !isLoopback(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 308);
    }
    return providerFor(url.origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
