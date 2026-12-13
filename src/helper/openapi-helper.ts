/**
 * OpenAPI helper functions: fetching and parsing OpenAPI specs from eBay's hosted
 * discovery service.
 *
 * Specs are never read from disk: eBay serves them at runtime, so nothing is bundled.
 */
import { type OpenAPIV3 } from "openapi-types";
import * as yaml from "js-yaml";
import { buildHeadersFromInput, makeEbayRequest } from "./http-helper.js";
import { type EbayContext } from "./ebay-context.js";
import { logger } from "./logger.js";

/**
 * Minimal util.format replacement: replaces each %s in order
 */
export function formatUrl(template: string, ...args: string[]): string {
  let i = 0;
  return template.replace(/%s/g, () => (i < args.length ? args[i++] : "%s"));
}

/**
 * Query api spec and parse to OpenAPI document (supports both JSON and YAML)
 */
export async function queryAndParseOpenApiDoc(ctx: EbayContext, specTitle: string, operationId: string, specUrl: string): Promise<OpenAPIV3.Document> {
  const url = formatUrl(specUrl, encodeURIComponent(specTitle), encodeURIComponent(operationId));
  const headers = buildHeadersFromInput(ctx, undefined);
  const apiSpecRes = await makeEbayRequest(ctx, {
    method: "GET",
    url,
    headers,
  }, { discovery: true });
  const docData = apiSpecRes.data;
  if (docData && typeof docData === "object") {
    return docData as OpenAPIV3.Document;
  }
  try {
    // JSON is already handled by makeEbayRequest, so a string here is YAML (or junk)
    const parsed = yaml.load(String(docData ?? ""));
    if (parsed && typeof parsed === "object") {
      return parsed as OpenAPIV3.Document;
    }
  } catch (yamlError) {
    logger.error("failed to parse OpenAPI document !!!", yamlError);
  }
  return {} as OpenAPIV3.Document;
}
