/**
 * Constants used throughout the application
 */

/**
 * Environment options for the eBay API
 */
export enum ApiEnvironment {
  SANDBOX = "sandbox",
  PRODUCTION = "production"
}

/**
 * Resolve an ApiEnvironment from a string (normally the EBAY_API_ENV var).
 * Returns PRODUCTION if no match is found, so the stricter production rules
 * (read-only calls) apply whenever the value is missing or mistyped.
 */
export function findApiEnvironmentByValue(value: string | undefined): ApiEnvironment {
  const lowercaseValue = value?.toLowerCase();
  const matchedEnv = Object.entries(ApiEnvironment)
    .find(([_key, val]) => typeof val === "string" && val.toLowerCase() === lowercaseValue);
  return matchedEnv ? matchedEnv[1] as ApiEnvironment : ApiEnvironment.PRODUCTION;
}

/**
 * Recall apiDoc url by prompt
 */
export const RECALL_SPEC_BY_PROMPT_URL = "https://api.ebay.com/developer/mcp/v1/search?query=%s";
/**
 * url for query apiSpec with fields such as specTitle、operationId
 */
export const RECALL_SPEC_WITH_FIELD_URL = "https://api.ebay.com/developer/mcp/v1/search/%s?operationId=%s";

/**
 * API domain name, differentiated by api environment
 */
export const DOMAIN_NAME = {
  [ApiEnvironment.SANDBOX]: "api.sandbox.ebay.com",
  [ApiEnvironment.PRODUCTION]: "api.ebay.com",
};

/**
 * "apiz" domain (used by e.g. the Commerce Identity API), differentiated by api environment
 */
export const APIZ_DOMAIN_NAME = {
  [ApiEnvironment.SANDBOX]: "apiz.sandbox.ebay.com",
  [ApiEnvironment.PRODUCTION]: "apiz.ebay.com",
};

/**
 * eBay OAuth authorize (sign-in) host, differentiated by api environment
 */
export const AUTH_DOMAIN_NAME = {
  [ApiEnvironment.SANDBOX]: "auth.sandbox.ebay.com",
  [ApiEnvironment.PRODUCTION]: "auth.ebay.com",
};

/**
 * List of supported calling methods, differentiated by api environment.
 * Production is read-only (GET) unless EBAY_ALLOW_WRITES="true" (see allowedCallingMethods).
 */
export const SUPPORTED_CALLING_METHODS = {
  [ApiEnvironment.SANDBOX]: ["get", "put", "post", "delete", "options", "head", "patch", "trace"],
  [ApiEnvironment.PRODUCTION]: ["get"],
};

/**
 * Writes are always allowed in sandbox; in production only when EBAY_ALLOW_WRITES is "true".
 */
export function writesAllowed(apiEnv: ApiEnvironment, allowWritesVar: string | undefined): boolean {
  return apiEnv === ApiEnvironment.SANDBOX || allowWritesVar?.toLowerCase() === "true";
}

/**
 * REST methods a session may call
 */
export function allowedCallingMethods(apiEnv: ApiEnvironment, allowWrites: boolean): string[] {
  return allowWrites ? SUPPORTED_CALLING_METHODS[ApiEnvironment.SANDBOX] : SUPPORTED_CALLING_METHODS[apiEnv];
}

// ==================== GraphQL Configuration ====================

/**
 * GraphQL endpoint URLs by environment
 */
export const GRAPHQL_ENDPOINTS = {
  [ApiEnvironment.PRODUCTION]: "https://graphqlapi.ebay.com/graphql",
  [ApiEnvironment.SANDBOX]: "https://graphqlapi.sandbox.ebay.com/graphql",
};

/**
 * GraphQL schema search API endpoint
 */
export const GRAPHQL_SEARCH_URL = "https://api.ebay.com/developer/mcp/v1/gqlmcp/search";

/**
 * GraphQL query validation API endpoint
 */
export const GRAPHQL_VALIDATION_URL = "https://api.ebay.com/developer/mcp/v1/gqlmcp/validate";

/**
 * Supported GraphQL operations by environment
 * Production: Only Query allowed
 * Sandbox: Both Query and Mutation allowed
 */
export const SUPPORTED_GRAPHQL_OPERATIONS = {
  [ApiEnvironment.PRODUCTION]: ["query"],
  [ApiEnvironment.SANDBOX]: ["query", "mutation"],
};

/**
 * GraphQL operation types a session may run
 */
export function allowedGraphqlOperations(apiEnv: ApiEnvironment, allowWrites: boolean): string[] {
  return allowWrites ? SUPPORTED_GRAPHQL_OPERATIONS[ApiEnvironment.SANDBOX] : SUPPORTED_GRAPHQL_OPERATIONS[apiEnv];
}

/**
 * eBay OAuth token endpoints by environment
 */
export const TOKEN_ENDPOINTS = {
  [ApiEnvironment.SANDBOX]: "https://api.sandbox.ebay.com/identity/v1/oauth2/token",
  [ApiEnvironment.PRODUCTION]: "https://api.ebay.com/identity/v1/oauth2/token",
};

/**
 * eBay OAuth authorize endpoints by environment
 */
export const AUTHORIZE_ENDPOINTS = {
  [ApiEnvironment.SANDBOX]: `https://${AUTH_DOMAIN_NAME[ApiEnvironment.SANDBOX]}/oauth2/authorize`,
  [ApiEnvironment.PRODUCTION]: `https://${AUTH_DOMAIN_NAME[ApiEnvironment.PRODUCTION]}/oauth2/authorize`,
};

/**
 * Commerce Identity API getUser endpoints by environment
 */
export const IDENTITY_USER_ENDPOINTS = {
  [ApiEnvironment.SANDBOX]: `https://${APIZ_DOMAIN_NAME[ApiEnvironment.SANDBOX]}/commerce/identity/v1/user/`,
  [ApiEnvironment.PRODUCTION]: `https://${APIZ_DOMAIN_NAME[ApiEnvironment.PRODUCTION]}/commerce/identity/v1/user/`,
};

/**
 * Scope required to look up the signed-in eBay username.
 * Always requested, even if EBAY_SCOPES leaves it out.
 */
export const IDENTITY_SCOPE = "https://api.ebay.com/oauth/api_scope/commerce.identity.readonly";

/**
 * Refresh the eBay access token when it has less than this long left.
 */
export const EBAY_TOKEN_REFRESH_MARGIN_SECONDS = 5 * 60;

/**
 * User-Agent sent on every eBay request
 */
export const USER_AGENT = "EBAY-API-MCP-Tool/1.0";
