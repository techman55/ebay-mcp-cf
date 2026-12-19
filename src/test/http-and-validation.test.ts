import { describe, it, expect, vi, afterEach } from "vitest";
import { ApiEnvironment, allowedCallingMethods, allowedGraphqlOperations, writesAllowed } from "../constant/constants.js";
import {
  appendParams,
  buildFinalUrl,
  buildHeadersFromInput,
  makeEbayRequest,
  replaceDomainNameByEnvironment,
  toolErrorResult,
  EbayHttpError,
} from "../helper/http-helper.js";
import { DiscoveryUnavailableError, EbayReauthError, REAUTH_TOOL_MESSAGE, type EbayContext } from "../helper/ebay-context.js";
import { prepareBodySchema, validateRequestParameters } from "../helper/validation-helper.js";
import { type OpenAPIV3 } from "openapi-types";

const ctx = (apiEnv: ApiEnvironment, token = "user-token"): EbayContext => ({ apiEnv, allowWrites: apiEnv === ApiEnvironment.SANDBOX, getAccessToken: () => token });

afterEach(() => vi.unstubAllGlobals());

describe("replaceDomainNameByEnvironment", () => {
  it("pins the token to eBay API hosts for the environment, over https", () => {
    expect(replaceDomainNameByEnvironment("https://api.ebay.com/buy/browse/v1/item/1", ApiEnvironment.SANDBOX))
      .toBe("https://api.sandbox.ebay.com/buy/browse/v1/item/1");
    expect(replaceDomainNameByEnvironment("http://evil.example.com:8080/sell/account/v1/privilege", ApiEnvironment.PRODUCTION))
      .toBe("https://api.ebay.com/sell/account/v1/privilege");
    expect(replaceDomainNameByEnvironment("https://apiz.ebay.com/commerce/identity/v1/user/", ApiEnvironment.SANDBOX))
      .toBe("https://apiz.sandbox.ebay.com/commerce/identity/v1/user/");
  });

  it("keeps path placeholders encoded for buildFinalUrl", () => {
    const url = replaceDomainNameByEnvironment("https://api.ebay.com/buy/browse/v1/item/{item_id}", ApiEnvironment.PRODUCTION);
    expect(buildFinalUrl(url, { item_id: "v1|123|0" })).toBe("https://api.ebay.com/buy/browse/v1/item/v1%7C123%7C0");
  });
});

describe("headers", () => {
  it("always uses the session's token, whatever the caller sends", () => {
    const headers = buildHeadersFromInput(ctx(ApiEnvironment.PRODUCTION, "mine"), {
      authorization: ["Bearer someone-elses"], Host: ["evil.com"], "X-EBAY-C-MARKETPLACE-ID": ["EBAY_US"],
    });
    expect(headers.Authorization).toBe("Bearer mine");
    expect(headers.authorization).toBeUndefined();
    expect(headers.Host).toBeUndefined();
    expect(headers["X-EBAY-C-MARKETPLACE-ID"]).toBe("EBAY_US");
  });

  it("throws EbayReauthError when the session has no token", () => {
    const noToken: EbayContext = { apiEnv: ApiEnvironment.PRODUCTION, allowWrites: false, getAccessToken: () => { throw new EbayReauthError(); } };
    expect(() => buildHeadersFromInput(noToken, undefined)).toThrow(EbayReauthError);
  });
});

describe("appendParams", () => {
  it("skips empty values and repeats arrays", () => {
    expect(appendParams("https://x.test/p?a=1", { b: "two words", c: undefined, d: [1, 2] }))
      .toBe("https://x.test/p?a=1&b=two+words&d=1&d=2");
  });
});

describe("makeEbayRequest", () => {
  it("parses JSON and returns status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{\"ok\":true}", { status: 200 })));
    const resp = await makeEbayRequest(ctx(ApiEnvironment.PRODUCTION), { url: "https://api.ebay.com/x", method: "get" });
    expect(resp.data).toEqual({ ok: true });
  });

  it("turns a 401 into EbayReauthError, and the tool result into a reconnect message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{\"errors\":[]}", { status: 401 })));
    const err = await makeEbayRequest(ctx(ApiEnvironment.PRODUCTION), { url: "https://api.ebay.com/x", method: "GET" }).catch(e => e);
    expect(err).toBeInstanceOf(EbayReauthError);
    const result = toolErrorResult(err, "ignored");
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(REAUTH_TOOL_MESSAGE);
    expect(result.content[0].text).toMatch(/Reconnect/);
  });

  it("in sandbox, a 401 from a discovery endpoint is DiscoveryUnavailableError, not reauth", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 401 })));
    await expect(makeEbayRequest(ctx(ApiEnvironment.SANDBOX), { url: "https://api.ebay.com/developer/mcp/v1/search", method: "GET" }, { discovery: true }))
      .rejects.toBeInstanceOf(DiscoveryUnavailableError);
    // production: still a reauth
    await expect(makeEbayRequest(ctx(ApiEnvironment.PRODUCTION), { url: "https://api.ebay.com/developer/mcp/v1/search", method: "GET" }, { discovery: true }))
      .rejects.toBeInstanceOf(EbayReauthError);
  });

  it("other errors keep eBay's response body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{\"errors\":[{\"errorId\":1100}]}", { status: 403 })));
    const err = await makeEbayRequest(ctx(ApiEnvironment.PRODUCTION), { url: "https://api.ebay.com/x", method: "GET" }).catch(e => e);
    expect(err).toBeInstanceOf(EbayHttpError);
    expect(err.status).toBe(403);
    expect(err.data).toEqual({ errors: [{ errorId: 1100 }] });
  });

  it("sends JSON bodies but never a body on GET", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await makeEbayRequest(ctx(ApiEnvironment.SANDBOX), { url: "https://api.sandbox.ebay.com/x", method: "post", data: { a: 1 } });
    await makeEbayRequest(ctx(ApiEnvironment.SANDBOX), { url: "https://api.sandbox.ebay.com/x", method: "get", data: { a: 1 } });
    expect(fetchMock.mock.calls[0][1].body).toBe("{\"a\":1}");
    expect(fetchMock.mock.calls[0][1].method).toBe("POST");
    expect(fetchMock.mock.calls[1][1].body).toBeUndefined();
  });
});

describe("validateRequestParameters (cfworker json-schema, no eval)", () => {
  const spec = {
    openapi: "3.0.0",
    info: { title: "Browse API", version: "1" },
    servers: [{ url: "https://api.ebay.com/buy/browse/v1" }],
    paths: {
      "/item/{item_id}": {
        get: {
          operationId: "getItem",
          parameters: [
            { name: "item_id", in: "path", required: true, schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", maximum: 200 } },
          ],
        },
        post: { operationId: "postItem", requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["title"], properties: { title: { type: "string" } } } } } } },
      },
    },
  } as unknown as OpenAPIV3.Document;
  const url = "https://api.ebay.com/buy/browse/v1/item/%7Bitem_id%7D";

  it("accepts a valid request", () => {
    const res = validateRequestParameters(ApiEnvironment.PRODUCTION, url, spec, "GET", { urlVariables: { item_id: "1" }, urlQueryParams: { limit: "10" } });
    expect(res).toEqual({ isValid: true, errors: [] });
  });

  it("reports schema errors", () => {
    const res = validateRequestParameters(ApiEnvironment.PRODUCTION, url, spec, "GET", { urlVariables: { item_id: "1" }, urlQueryParams: { limit: "500" } });
    expect(res.isValid).toBe(false);
    expect(res.errors[0]).toMatch(/Invalid query parameter limit/);
  });

  it("blocks writes in production", () => {
    const res = validateRequestParameters(ApiEnvironment.PRODUCTION, url, spec, "POST", { requestBody: { title: "x" } });
    expect(res).toEqual({ isValid: false, errors: ["Method POST is not supported in production environment"] });
  });

  it("allows writes in production when EBAY_ALLOW_WRITES is on", () => {
    const methods = allowedCallingMethods(ApiEnvironment.PRODUCTION, true);
    expect(validateRequestParameters(ApiEnvironment.PRODUCTION, url, spec, "POST", { requestBody: { title: "x" } }, methods).isValid).toBe(true);
  });

  it("validates request bodies in sandbox", () => {
    expect(validateRequestParameters(ApiEnvironment.SANDBOX, url, spec, "POST", { requestBody: { title: 5 } }).errors[0])
      .toMatch(/Invalid request body/);
    expect(validateRequestParameters(ApiEnvironment.SANDBOX, url, spec, "POST", { requestBody: { title: "ok" } }).isValid).toBe(true);
  });
});

describe("EBAY_ALLOW_WRITES", () => {
  it("is off in production unless set to true; sandbox always allows writes", () => {
    expect(writesAllowed(ApiEnvironment.PRODUCTION, undefined)).toBe(false);
    expect(writesAllowed(ApiEnvironment.PRODUCTION, "false")).toBe(false);
    expect(writesAllowed(ApiEnvironment.PRODUCTION, "TRUE")).toBe(true);
    expect(writesAllowed(ApiEnvironment.SANDBOX, undefined)).toBe(true);
  });

  it("controls REST methods and GraphQL operations", () => {
    expect(allowedCallingMethods(ApiEnvironment.PRODUCTION, false)).toEqual(["get"]);
    expect(allowedCallingMethods(ApiEnvironment.PRODUCTION, true)).toContain("post");
    expect(allowedGraphqlOperations(ApiEnvironment.PRODUCTION, false)).toEqual(["query"]);
    expect(allowedGraphqlOperations(ApiEnvironment.PRODUCTION, true)).toEqual(["query", "mutation"]);
  });
});

describe("request body schemas: $refs and eBay's string-typed JSON maps", () => {
  // Shape of eBay's Inventory API spec: Product.aspects is typed string but must be an object
  const inventorySpec = {
    openapi: "3.0.0",
    info: { title: "Inventory API", version: "1" },
    servers: [{ url: "https://api.ebay.com/sell/inventory/v1" }],
    paths: {
      "/inventory_item/{sku}": {
        put: {
          operationId: "createOrReplaceInventoryItem",
          parameters: [{ name: "sku", in: "path", required: true, schema: { type: "string" } }],
          requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/InventoryItem" } } } },
        },
      },
    },
    components: {
      schemas: {
        InventoryItem: { type: "object", properties: { condition: { type: "string" }, conditionDescription: { type: "string" }, product: { $ref: "#/components/schemas/Product" } } },
        Product: {
          type: "object",
          properties: {
            title: { type: "string" },
            aspects: { type: "string", description: "This is a collection of item specifics ... in JSON format, e.g. {\"Brand\": [\"GoPro\"]}" },
            imageUrls: { type: "array", items: { type: "string" } },
          },
        },
        Node: { type: "object", properties: { child: { $ref: "#/components/schemas/Node" } } },
      },
    },
  } as unknown as OpenAPIV3.Document;
  const url = "https://api.ebay.com/sell/inventory/v1/inventory_item/%7Bsku%7D";
  const methods = ["get", "put"];

  it("accepts item specifics as a JSON object", () => {
    const res = validateRequestParameters(ApiEnvironment.PRODUCTION, url, inventorySpec, "PUT", {
      urlVariables: { sku: "SKU-1" },
      requestBody: { condition: "USED_EXCELLENT", conditionDescription: "Light wear", product: { title: "Pico W", aspects: { Brand: ["Raspberry Pi"], Model: ["Pico W"] } } },
    }, methods);
    expect(res).toEqual({ isValid: true, errors: [] });
  });

  it("still checks the rest of the body through the $refs", () => {
    const res = validateRequestParameters(ApiEnvironment.PRODUCTION, url, inventorySpec, "PUT", {
      urlVariables: { sku: "SKU-1" },
      requestBody: { product: { title: 42, aspects: { Brand: ["x"] } } },
    }, methods);
    expect(res.isValid).toBe(false);
    expect(res.errors[0]).toMatch(/Invalid request body/);
    expect(res.errors[0]).toMatch(/title/);
  });

  it("handles recursive refs without looping", () => {
    const out = prepareBodySchema({ $ref: "#/components/schemas/Node" }, inventorySpec) as { type: string; properties: { child: unknown } };
    expect(out.type).toBe("object");
    expect(out.properties.child).toEqual({}); // the self-reference is cut, not followed forever
  });
});
