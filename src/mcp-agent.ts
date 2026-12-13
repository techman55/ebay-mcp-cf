/**
 * The MCP server, one Durable Object per MCP session.
 * Tool logic is the original eBay tool code; only the transport and token source changed.
 */
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { findApiEnvironmentByValue, writesAllowed } from "./constant/constants.js";
import { EbayReauthError, type EbayContext } from "./helper/ebay-context.js";
import { logger } from "./helper/logger.js";
import { registerOpenApiTools } from "./service/openapi-service.js";
import { registerGraphQLTools } from "./service/graphql-service.js";
import { type EbayProps } from "./auth/ebay-oauth.js";

export const SERVER_VERSION = "2.0.0";

export class EbayMCP extends McpAgent<Env, Record<string, never>, EbayProps> {
  server = new McpServer({
    name: "ebay-api-mcp-server",
    version: SERVER_VERSION,
  });

  async init(): Promise<void> {
    logger.setDebug(this.env.EBAY_MCP_DEBUG === "true");

    const apiEnv = findApiEnvironmentByValue(this.env.EBAY_API_ENV);
    const ctx: EbayContext = {
      apiEnv,
      allowWrites: writesAllowed(apiEnv, this.env.EBAY_ALLOW_WRITES),
      // Read on every call, so a refreshed token (see syncProps) is picked up
      getAccessToken: () => {
        const token = this.props?.accessToken;
        if (!token) {throw new EbayReauthError();}
        return token;
      },
    };

    registerOpenApiTools(this.server, ctx);
    registerGraphQLTools(this.server, ctx);
  }

  /**
   * Called by the Worker before every request to this session with the props from the
   * caller's (just validated) MCP access token. The Agents SDK only applies props when a
   * session's Durable Object starts, so without this a running session would keep using
   * the eBay token it started with after the client refreshes.
   */
  async syncProps(props: EbayProps): Promise<void> {
    if (this.props?.accessToken !== props.accessToken || this.props?.username !== props.username) {
      await this.updateProps(props);
    }
  }
}
