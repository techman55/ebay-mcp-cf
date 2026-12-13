/**
 * OpenAPI service for registering tools with MCP server
 */
import { type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, type ZodTypeAny } from "zod";
import { RECALL_SPEC_BY_PROMPT_URL, RECALL_SPEC_WITH_FIELD_URL, allowedCallingMethods } from "../constant/constants.js";
import { formatUrl, queryAndParseOpenApiDoc } from "../helper/openapi-helper.js";
import { validateRequestParameters as validateRequestParametersFromHelper } from "../helper/validation-helper.js";
import { buildHeadersFromInput, buildFinalUrl, replaceDomainNameByEnvironment, formatHttpError, makeEbayRequest, toolErrorResult, EbayHttpError } from "../helper/http-helper.js";
import { DiscoveryUnavailableError, type EbayContext } from "../helper/ebay-context.js";
import { logger } from "../helper/logger.js";

const QUERY_API_TOOL_DESCRIPTION = `eBay OpenAPI/REST API Search Tool

Searches eBay REST/OpenAPI APIs for endpoints, docs, parameters, schemas, and auth requirements.

Use for REST/OpenAPI requests or when you need details about an eBay REST endpoint.

Routing:
- REST/OpenAPI specified: use this tool only.
- GraphQL specified: use the GraphQL tool instead.
- API type unspecified: call this tool and query_ebay_graphql tool in parallel, then compare.

Input:
- Natural-language query.

Returns:
- Relevant eBay REST/OpenAPI specs and endpoint details.`;

const INVOKE_API_TOOL_DESCRIPTION = `eBay Public API Invocation Tool

Purpose: Executes actual calls to eBay's public APIs using known OpenAPI specifications to retrieve real data and fulfill user requests.

When to use:
- When you have a specific eBay API endpoint and its OpenAPI specification in the current context
- When you need to fetch actual data from eBay (not just API documentation)
- When fulfilling user requests that require live eBay marketplace data
- After using the search tool to identify the correct API endpoint

Prerequisites:
- The target API's OpenAPI specification must be available in the current context
- If the OpenAPI spec is unknown, use the eBay API search tool first

Input requirements:
- Request parameters that strictly comply with the OpenAPI specification data types
- Request body (if required) formatted according to the OpenAPI schema

Expected workflow:
1. Use search tool to find relevant eBay API if specification is unknown
2. Extract parameter requirements from the OpenAPI spec
3. Execute the API call with properly formatted data

Output format:
- JSON response data from the eBay API
- HTTP status codes and response headers
- Error details and troubleshooting guidance if the call fails

Error handling:
- If the tool returns authentication and authorization issues, stop the tool and ask user to use token with required auth scopes.
- If the tool returns an error, analyze the error message and adjust the request parameters according to the API specification, and retry. 
`;


/**
 * Register OpenAPI tools with MCP server
 * (The EBAY_API_DOC_URL_FILE per-operation tools were removed: they read local files,
 * which a multi-user remote server cannot do.)
 */
export function registerOpenApiTools(server: McpServer, ctx: EbayContext): void {
  registerCustomTools(server, ctx);
  registerPrompts(server);
}

/**
 * Register custom API tools to enable interaction with eBay OpenAPI services
 * This function registers two primary tools:
 * 1. queryAPI - For discovering API specifications
 * 2. invokeAPI - For executing API calls with validation
 */
function registerCustomTools(server: McpServer, ctx: EbayContext): void {
  registerQueryApiTool(server, ctx);
  registerInvokeApiTool(server, ctx);
}

/**
 * Register a tool for querying API specifications based on natural language prompts
 */
function registerQueryApiTool(server: McpServer, ctx: EbayContext): void {
  const inputSchema = { prompt: z.string() };

  server.registerTool(
    "query_ebay_api",
    {
      description: QUERY_API_TOOL_DESCRIPTION,
      inputSchema: inputSchema as any
    },
    async (input: any) => {
      try {
        const url = formatUrl(RECALL_SPEC_BY_PROMPT_URL, encodeURIComponent(input.prompt));
        const headers = buildHeadersFromInput(ctx, undefined);
        const resp = await makeEbayRequest(ctx, {
          url,
          method: "GET",
          headers
        }, { discovery: true });
        return {
          content: [
              { type: "text" as const, text: resp.data ? (typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data, null, 2)) : "No response body" }
          ],
        };
      } catch (error) {
        return toolErrorResult(error, `Error: ${formatHttpError(error)}`);
      }
    },
  );
}

/**
 * Register a tool for executing API calls with proper validation and error handling
 */
function registerInvokeApiTool(server: McpServer, ctx: EbayContext): void {
  const inputSchema = getInvokeApiSchema();

  server.registerTool(
    "call_ebay_api",
    {
      description: INVOKE_API_TOOL_DESCRIPTION,
      inputSchema: inputSchema as any
    },
    async (input: any, _extra: any) => {
      try {
        // Write block (production without EBAY_ALLOW_WRITES): checked up front as well as
        // in validation, so it holds even if spec validation is skipped
        const allowedMethods = allowedCallingMethods(ctx.apiEnv, ctx.allowWrites);
        if (!allowedMethods.includes(String(input.method).toLowerCase())) {
          return {
            content: [
              { type: "text" as const, text: "Request validation failed:" },
              { type: "text" as const, text: `Method ${input.method} is not supported in ${ctx.apiEnv} environment. Allowed methods: ${allowedMethods.join(", ").toUpperCase()}` },
            ],
            isError: true,
          };
        }

        // Build headers
        const headers = buildHeadersFromInput(ctx, input.headers);
        const replacedDomainUrl = replaceDomainNameByEnvironment(input.url, ctx.apiEnv);
        let notice = "";

        try {
          // query and parse apiSpec by specTitle and operationId
          const openApiDoc = await queryAndParseOpenApiDoc(ctx, input.specTitle, input.operationId, RECALL_SPEC_WITH_FIELD_URL);
          if (!openApiDoc?.paths || Object.keys(openApiDoc.paths).length === 0) {
            throw new EbayHttpError(200, "OK", "Spec service returned no usable spec", RECALL_SPEC_WITH_FIELD_URL);
          }

          // Validate req parameters against OpenAPI spec
          const reqParamValidation = validateRequestParametersFromHelper(ctx.apiEnv, replacedDomainUrl, openApiDoc, input.method, {
            urlVariables: input.urlVariables,
            urlQueryParams: input.urlQueryParams,
            headers,
            requestBody: input.requestBody,
          }, allowedMethods);
          if (!reqParamValidation.isValid) {
            return {
              content: [
                { type: "text" as const, text: "Request validation failed:" },
                { type: "text" as const, text: reqParamValidation.errors.join("\n") },
              ],
              isError: true,
            };
          }
        } catch (error) {
          // Pre-validation is optional: eBay validates the request itself. If eBay's spec service
          // can't supply the spec (it may not accept sandbox tokens, and its lookup by
          // specTitle/operationId can fail outright), make the call unvalidated instead of failing.
          // A 401 for the user's own token (EbayReauthError) still ends the call.
          if (error instanceof DiscoveryUnavailableError) {
            logger.warn("Spec validation skipped: discovery service unavailable for sandbox token");
            notice = "Note: request was not validated against the OpenAPI spec (eBay's spec service does not accept sandbox tokens).\n\n";
          } else if (error instanceof EbayHttpError) {
            logger.warn(`Spec validation skipped: spec lookup failed (HTTP ${error.status}) for ${input.specTitle}/${input.operationId}`);
            notice = "Note: request was not pre-validated (eBay's spec service could not return this operation's spec).\n\n";
          } else {
            throw error;
          }
        }

        const resp = await makeEbayRequest(ctx, {
          url : buildFinalUrl(replacedDomainUrl, input.urlVariables),
          method: input.method,
          headers,
          params: input.urlQueryParams,
          data : input.requestBody
        });

        return {
          content: [
            { type: "text" as const, text: notice + (resp.data ? (typeof resp.data === "string" ? resp.data : JSON.stringify(resp.data, null, 2)) : "No response body") },
          ],
        };
      } catch (error) {
        return toolErrorResult(error, `Error in invokeOpenAPI tool: ${formatHttpError(error)}`);
      }
    },
  );
}

/**
 * Define the schema for invokeAPI tool parameters
 */
function getInvokeApiSchema(): Record<string, ZodTypeAny> {
  return {
    url: z.string().describe("The complete request API URL, url and basePath need to be put in together. don't replace path variables, maintain variables such as {item_id}, the variable will be replaced by urlVariables input in tool."),
    method: z.string().describe("The request API method (GET, POST, PUT, DELETE, ...)"),
    headers: z.record(z.string(), z.array(z.string())).optional().describe("The API header params"),
    urlVariables: z.record(z.string(), z.any()).optional().describe("The API path variables"),
    urlQueryParams: z.record(z.string(), z.string()).optional().describe("The API query parameters"),
    requestBody: z.record(z.string(), z.any()).optional().describe("The API request body"),
    specTitle: z.string().describe("The OpenAPI spec title from info.title"),
    operationId: z.string().describe("The OpenAPI operationId"),
  };
}


//-----------------------------------------prompt--------------------------------------------
/**
 * Register MCP prompts to guide LLM in using eBay API tools effectively
 */
function registerPrompts(server: McpServer): void {
  const argsSchema = {
    user_input: z.string().describe("The user's original request"),
  };

  server.registerPrompt(
    "interpret_user_request",
    {
      description: "Convert abstract user requests into specific eBay API tool calls",
      argsSchema: argsSchema as any
    },
    async (args: any) => {
      const { user_input } = args;

      // analyze the user input to determine intent and suggest API calls
      const suggestions = analyzeUserIntent(user_input);

      return {
        messages: [
          {
            role: "assistant" as const,
            content: {
              type: "text" as const,
              text: suggestions
            }
          }
        ]
      };
    }
  );
}


function analyzeUserIntent(userInput: string): string {
  return `Request: "${userInput}"

       Available eBay API tools:
      - **query_ebay_api**: Search for API specifications using natural language descriptions
      - **call_ebay_api**: Execute actual API calls using discovered specifications

      Task: Analyze the user's intent and directly use the appropriate tool(s). 

      For query_ebay_api, use descriptive prompts that explain what functionality you're looking for (e.g., describe the type of operation, data, or capability the user needs).

      Proceed immediately with the most suitable approach.`;
}