// End-to-end test: the real bundled Worker in Miniflare (workerd), with eBay mocked.
//
//   npm run test:e2e
//
// Covers: dynamic client registration, approval page, redirect to eBay with the RuName,
// /callback code exchange + getUser, MCP token issue, two users in parallel (isolation),
// MCP token refresh -> eBay refresh -> the running session uses the new token, a short
// forced TTL, the 401 "reconnect" message, and the production write block.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const RUNAME = "Test_App-TestApp-SBX-runame";
const CLIENT_ID = "TestApp-SBX-client";
const CLIENT_SECRET = "SBX-secret";
const REDIRECT_URI = "http://localhost:6274/oauth/callback";
const ACCOUNT_PATH = "/sell/account/v1/privilege";

// ---------------------------------------------------------------- mock eBay
function createMockEbay(apiEnv) {
  const sb = apiEnv === "sandbox" ? "sandbox." : "";
  const state = {
    users: { "code-alice": "alice_seller", "code-bob": "bob_buyer" },
    tokens: new Map(), // access token -> username
    refreshTokens: new Map(), // refresh token -> username
    counter: 0,
    revoked: new Set(),
    calls: { tokenCode: 0, tokenRefresh: 0, getUser: 0, api: [] },
    authorizeUrls: [],
  };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const issue = (username) => {
    const token = `at-${username}-${++state.counter}`;
    state.tokens.set(token, username);
    return token;
  };
  const bearerUser = (req) => {
    const token = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
    return { token, user: state.revoked.has(token) ? undefined : state.tokens.get(token) };
  };

  async function fetchHandler(req) {
    const url = new URL(req.url);
    const host = url.host;

    if (host === `api.${sb}ebay.com` && url.pathname === "/identity/v1/oauth2/token") {
      assert.equal(req.headers.get("authorization"), `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`);
      const body = new URLSearchParams(await req.text());
      if (body.get("grant_type") === "authorization_code") {
        state.calls.tokenCode++;
        assert.equal(body.get("redirect_uri"), RUNAME, "redirect_uri must be the RuName");
        const username = state.users[body.get("code")];
        if (!username) {return json({ error: "invalid_grant" }, 400);}
        const refresh = `rt-${username}`;
        state.refreshTokens.set(refresh, username);
        // expires_in 600 (< 15 min refresh threshold) so every MCP refresh also refreshes at eBay
        return json({ access_token: issue(username), expires_in: 600, refresh_token: refresh, refresh_token_expires_in: 47304000, token_type: "User Access Token" });
      }
      if (body.get("grant_type") === "refresh_token") {
        state.calls.tokenRefresh++;
        const username = state.refreshTokens.get(body.get("refresh_token"));
        if (!username) {return json({ error: "invalid_grant", error_description: "bad refresh token" }, 400);}
        return json({ access_token: issue(username), expires_in: 600, token_type: "User Access Token" });
      }
      return json({ error: "unsupported_grant_type" }, 400);
    }

    if (host === `apiz.${sb}ebay.com` && url.pathname === "/commerce/identity/v1/user/") {
      state.calls.getUser++;
      const { user } = bearerUser(req);
      return user ? json({ userId: `id-${user}`, username: user }) : json({ errors: [{ errorId: 1001 }] }, 401);
    }

    // eBay's hosted spec service (production host only)
    if (host === "api.ebay.com" && url.pathname.startsWith("/developer/mcp/v1/search/")) {
      const { user } = bearerUser(req);
      if (!user) {return json({ errors: [{ errorId: 1001 }] }, 401);}
      if (decodeURIComponent(url.pathname).endsWith("/Broken Spec")) {
        // what eBay's lookup currently returns for e.g. Browse API
        return new Response(`Failed to get operation=[${url.searchParams.get("operationId")}] from specTitle=[Broken Spec]`, { status: 400 });
      }
      return json({
        openapi: "3.0.0",
        info: { title: "Account v1 API", version: "1" },
        servers: [{ url: "https://api.ebay.com/sell/account/v1" }],
        paths: { "/privilege": { get: { operationId: "getPrivileges", parameters: [] }, post: { operationId: "fakeWrite", parameters: [] } } },
      });
    }
    if (host === "api.ebay.com" && url.pathname === "/developer/mcp/v1/search") {
      const { user } = bearerUser(req);
      return user ? json({ results: [`spec results for ${user}`] }) : json({ errors: [] }, 401);
    }

    if (host === "api.ebay.com" && url.pathname.startsWith("/developer/mcp/v1/gqlmcp/")) {
      const { user } = bearerUser(req);
      if (!user) {return json({ errors: [] }, 401);}
      return url.pathname.endsWith("/validate") ? json({ valid: true }) : json({ sdl: "type Query { me: User }" });
    }
    if (host === `graphqlapi.${sb}ebay.com` && url.pathname === "/graphql") {
      const { token, user } = bearerUser(req);
      state.calls.api.push({ method: "GRAPHQL", token, user });
      if (!user) {return json({ errors: [{ message: "Unauthorized" }] }, 401);}
      return json({ data: { me: { username: user } } });
    }

    if (host === `api.${sb}ebay.com` && url.pathname === ACCOUNT_PATH) {
      const { token, user } = bearerUser(req);
      state.calls.api.push({ method: req.method, token, user });
      if (!user) {return json({ errors: [{ errorId: 1001, message: "Invalid access token" }] }, 401);}
      return json({ sellerAccountOf: user, tokenUsed: token });
    }

    return new Response(`mock eBay: unexpected ${req.method} ${req.url}`, { status: 599 });
  }

  return { state, fetchHandler };
}

// ---------------------------------------------------------------- helpers
class CookieJar {
  constructor() { this.cookies = new Map(); }
  store(res) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (/max-age=0/i.test(c) || value === "") {this.cookies.delete(name);} else {this.cookies.set(name, value);}
    }
  }
  header() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "); }
}

const b64url = (buf) => Buffer.from(buf).toString("base64url");

async function registerClient(origin) {
  const res = await fetch(`${origin}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "E2E Inspector <script>", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()).client_id;
}

/** Full browser-style sign-in for one eBay user; returns MCP tokens */
async function signIn(origin, clientId, ebayCode, mock, apiEnv) {
  const jar = new CookieJar();
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const authUrl = new URL(`${origin}/authorize`);
  Object.entries({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: "S256", state: "client-state-123", resource: `${origin}/mcp` })
    .forEach(([k, v]) => authUrl.searchParams.set(k, v));

  // 1. approval page
  let res = await fetch(authUrl, { redirect: "manual", headers: { cookie: jar.header() } });
  jar.store(res);
  const html = await res.text();
  assert.equal(res.status, 200, html);
  assert.match(html, /Allow E2E Inspector &#60;script&#62; to use your eBay account\?/, "client name shown, escaped");
  assert.match(html, /localhost/);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  const handle = html.match(/name="handle" value="([^"]+)"/)[1];

  // 2. approve -> redirect to eBay
  res = await fetch(authUrl, {
    method: "POST", redirect: "manual",
    headers: { cookie: jar.header(), "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  jar.store(res);
  assert.equal(res.status, 302, await res.clone().text());
  const ebayAuthorize = new URL(res.headers.get("location"));
  mock.state.authorizeUrls.push(ebayAuthorize.toString());
  assert.equal(`${ebayAuthorize.origin}${ebayAuthorize.pathname}`, apiEnv === "sandbox" ? "https://auth.sandbox.ebay.com/oauth2/authorize" : "https://auth.ebay.com/oauth2/authorize");
  assert.equal(ebayAuthorize.searchParams.get("redirect_uri"), RUNAME);
  assert.equal(ebayAuthorize.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(ebayAuthorize.searchParams.get("response_type"), "code");
  assert.ok(ebayAuthorize.searchParams.get("scope").includes("https://api.ebay.com/oauth/api_scope/commerce.identity.readonly"));
  const ebayState = ebayAuthorize.searchParams.get("state");
  assert.ok(ebayState?.startsWith("mcp."), "our eBay state carries the mcp. marker");

  // 3. state replayed from another browser (no cookie) is refused
  const forged = await fetch(`${origin}/callback?state=${encodeURIComponent(ebayState)}&code=${ebayCode}`, { redirect: "manual" });
  assert.equal(forged.status, 400, "callback without the browser-binding cookie must fail");

  // 4. eBay redirects back to the RuName's accepted URL
  res = await fetch(`${origin}/callback?state=${encodeURIComponent(ebayState)}&code=${ebayCode}&expires_in=299`, { redirect: "manual", headers: { cookie: jar.header() } });
  jar.store(res);
  assert.equal(res.status, 302, await res.clone().text());
  const back = new URL(res.headers.get("location"));
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT_URI);
  assert.equal(back.searchParams.get("state"), "client-state-123");
  const code = back.searchParams.get("code");

  // 5. state is single-use
  const replay = await fetch(`${origin}/callback?state=${encodeURIComponent(ebayState)}&code=${ebayCode}`, { redirect: "manual", headers: { cookie: jar.header() } });
  assert.equal(replay.status, 400, "state must be single-use");

  // 6. token exchange
  res = await fetch(`${origin}/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: `${origin}/mcp` }),
  });
  const tokens = await res.json();
  assert.equal(res.status, 200, JSON.stringify(tokens));
  return tokens;
}

async function refresh(origin, clientId, refreshToken) {
  const res = await fetch(`${origin}/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: `${origin}/mcp` }),
  });
  return { status: res.status, body: await res.json() };
}

async function connect(origin, accessToken) {
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  const client = new Client({ name: "e2e", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

const accountCall = (method = "GET") => ({
  name: "call_ebay_api",
  arguments: { url: `https://api.ebay.com${ACCOUNT_PATH}`, method, specTitle: "Account v1 API", operationId: "getPrivileges" },
});
const text = (result) => result.content.map(c => c.text).join("\n");

/** Raw JSON-RPC tools/call on an existing session with a (possibly new) bearer token */
async function rawToolCall(origin, sessionId, accessToken, call, id = 99) {
  const res = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`, "mcp-session-id": sessionId,
      "content-type": "application/json", accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: call }),
  });
  const body = await res.text();
  assert.equal(res.status, 200, body);
  const line = body.split("\n").find(l => l.startsWith("data:") && l.includes(`"id":${id}`)) ?? body;
  return JSON.parse(line.replace(/^data:\s*/, "")).result;
}

async function startWorker(scriptPath, apiEnv, extraBindings = {}) {
  const mock = createMockEbay(apiEnv);
  // Miniflare 5 takes a new config shape; convert the familiar v4 options
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1",
    port: 0,
    workers: [{
    name: "ebay-mcp",
    modules: [{ type: "ESModule", path: scriptPath }],
    modulesRoot: join(scriptPath, ".."),
    compatibilityDate: "2026-12-01",
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    durableObjects: { MCP_OBJECT: { className: "EbayMCP", useSQLite: true } },
    kvNamespaces: ["OAUTH_KV"],
    bindings: {
      EBAY_API_ENV: apiEnv,
      EBAY_SCOPES: "https://api.ebay.com/oauth/api_scope",
      EBAY_CLIENT_ID: CLIENT_ID,
      EBAY_CLIENT_SECRET: CLIENT_SECRET,
      EBAY_RUNAME: RUNAME,
      COOKIE_ENCRYPTION_KEY: "e2e-cookie-key-0123456789abcdef0123456789abcdef",
      ...extraBindings,
    },
    outboundService: mock.fetchHandler,
    }],
  }));
  const url = await mf.ready;
  return { mf, mock, origin: url.origin };
}

// ---------------------------------------------------------------- tests
const results = [];
async function step(name, fn) {
  try {
    await fn();
    results.push(`  ✔ ${name}`);
    console.log(`  ✔ ${name}`);
  } catch (error) {
    console.log(`  ✘ ${name}`);
    throw error;
  }
}

async function main() {
  const outdir = mkdtempSync(join(tmpdir(), "ebay-mcp-e2e-"));
  execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--env=", "--outdir", outdir], { stdio: "ignore", env: { ...process.env, WRANGLER_HIDE_BANNER: "true" } });
  const script = join(outdir, "index.js");

  console.log("\nSandbox worker (forced MCP access-token TTL = 60s)");
  const sb = await startWorker(script, "sandbox", {
    MCP_ACCESS_TOKEN_TTL_SECONDS: "60",
    EBAY_FORWARD_CALLBACK_URL: "https://other-app.example/api/auth/ebay/callback",
    EBAY_FORWARD_DECLINED_URL: "https://other-app.example/",
  });
  const { origin, mock } = sb;
  try {
    await step("unauthenticated /mcp gets 401 + OAuth discovery", async () => {
      const res = await fetch(`${origin}/mcp`, { method: "POST", body: "{}" });
      assert.equal(res.status, 401);
      assert.match(res.headers.get("www-authenticate"), /resource_metadata=/);
      const meta = await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json();
      assert.equal(meta.registration_endpoint, `${origin}/register`);
      assert.equal(meta.authorization_endpoint, `${origin}/authorize`);
      const prm = await (await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).json();
      assert.equal(prm.resource, `${origin}/mcp`);
    });

    await step("privacy page and eBay 'Not now' page render", async () => {
      const privacy = await fetch(`${origin}/privacy`);
      assert.equal(privacy.status, 200);
      assert.match(await privacy.text(), /Privacy policy/);
      const declined = await fetch(`${origin}/callback`);
      assert.equal(declined.status, 200);
      assert.match(await declined.text(), /sign-in cancelled/);
    });

    await step("shared RuName: another app's eBay callbacks are forwarded untouched", async () => {
      const ok = await fetch(`${origin}/callback?state=neil-state-123&code=v%5E1.1%23abc&expires_in=299`, { redirect: "manual" });
      assert.equal(ok.status, 302);
      const to = new URL(ok.headers.get("location"));
      assert.equal(`${to.origin}${to.pathname}`, "https://other-app.example/api/auth/ebay/callback");
      assert.equal(to.searchParams.get("state"), "neil-state-123");
      assert.equal(to.searchParams.get("code"), "v^1.1#abc");
      assert.equal(to.searchParams.get("expires_in"), "299");
      const declined = await fetch(`${origin}/callback?state=neil-state-123`, { redirect: "manual" });
      assert.equal(declined.headers.get("location"), "https://other-app.example/?state=neil-state-123");
      assert.equal(mock.state.calls.tokenCode, 0, "no code exchange for forwarded callbacks");
    });

    const clientId = await registerClient(origin);
    let alice, bob;
    await step("two different eBay users sign in through the same client (DCR)", async () => {
      [alice, bob] = await Promise.all([
        signIn(origin, clientId, "code-alice", mock, "sandbox"),
        signIn(origin, clientId, "code-bob", mock, "sandbox"),
      ]);
      assert.equal(mock.state.calls.tokenCode, 2);
      assert.equal(mock.state.calls.getUser, 2);
    });

    await step("forced short TTL: MCP access token expires_in = 60", async () => {
      assert.equal(alice.expires_in, 60);
      assert.ok(alice.refresh_token);
    });

    let aliceConn, bobConn;
    await step("both sessions list the 4 tools", async () => {
      [aliceConn, bobConn] = await Promise.all([connect(origin, alice.access_token), connect(origin, bob.access_token)]);
      const tools = (await aliceConn.client.listTools()).tools.map(t => t.name).sort();
      assert.deepEqual(tools, ["call_ebay_api", "call_ebay_graphql", "query_ebay_api", "query_ebay_graphql"]);
      const prompts = (await aliceConn.client.listPrompts()).prompts.map(p => p.name).sort();
      assert.deepEqual(prompts, ["interpret_graphql_request", "interpret_user_request"]);
    });

    let aliceToken1;
    await step("sessions are isolated: parallel calls each use their own eBay token", async () => {
      const calls = [];
      for (let i = 0; i < 5; i++) {
        calls.push(aliceConn.client.callTool(accountCall()).then(r => ["alice", r]));
        calls.push(bobConn.client.callTool(accountCall()).then(r => ["bob", r]));
      }
      for (const [who, r] of await Promise.all(calls)) {
        assert.ok(!r.isError, text(r));
        const data = JSON.parse(text(r));
        assert.equal(data.sellerAccountOf, who === "alice" ? "alice_seller" : "bob_buyer");
      }
      aliceToken1 = JSON.parse(text(await aliceConn.client.callTool(accountCall()))).tokenUsed;
      assert.match(aliceToken1, /^at-alice_seller-/);
    });

    await step("GraphQL calls are isolated too", async () => {
      const [ra, rb] = await Promise.all([
        aliceConn.client.callTool({ name: "call_ebay_graphql", arguments: { query: "query { me { username } }" } }),
        bobConn.client.callTool({ name: "call_ebay_graphql", arguments: { query: "query { me { username } }" } }),
      ]);
      assert.equal(JSON.parse(text(ra)).data.me.username, "alice_seller");
      assert.equal(JSON.parse(text(rb)).data.me.username, "bob_buyer");
    });

    await step("sandbox allows writes (POST passes the method block)", async () => {
      const r = await aliceConn.client.callTool(accountCall("POST"));
      assert.ok(!r.isError, text(r));
      assert.equal(mock.state.calls.api.at(-1).method, "POST");
    });

    await step("MCP refresh -> eBay refresh -> running session uses the new eBay token", async () => {
      const before = mock.state.calls.tokenRefresh;
      const { status, body } = await refresh(origin, clientId, alice.refresh_token);
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.expires_in, 60);
      assert.equal(mock.state.calls.tokenRefresh, before + 1, "eBay refresh_token grant called once");
      // same MCP session, new bearer token
      const r = await rawToolCall(origin, aliceConn.transport.sessionId, body.access_token, accountCall());
      const data = JSON.parse(text(r));
      assert.equal(data.sellerAccountOf, "alice_seller");
      assert.notEqual(data.tokenUsed, aliceToken1, "session must switch to the refreshed eBay token");
      alice = { ...alice, ...body };
    });

    await step("a token presented on another session id acts only as its own user", async () => {
      // alice's token presented on bob's session id: must act as alice, never as bob
      const r = await rawToolCall(origin, bobConn.transport.sessionId, alice.access_token, accountCall());
      assert.equal(JSON.parse(text(r)).sellerAccountOf, "alice_seller");
    });

    await step("eBay 401 -> clear 'reconnect' tool error, no crash", async () => {
      const r = await rawToolCall(origin, aliceConn.transport.sessionId, alice.access_token, accountCall());
      mock.state.revoked.add(JSON.parse(text(r)).tokenUsed);
      const r2 = await rawToolCall(origin, aliceConn.transport.sessionId, alice.access_token, accountCall());
      assert.equal(r2.isError, true);
      assert.match(text(r2), /expired or been revoked/);
      assert.match(text(r2), /Reconnect this connector/);
      // GraphQL path too
      const r3 = await rawToolCall(origin, aliceConn.transport.sessionId, alice.access_token, { name: "call_ebay_graphql", arguments: { query: "query { me { username } }" } });
      assert.equal(r3.isError, true);
      assert.match(text(r3), /Reconnect this connector/);
    });

    await step("revoked eBay refresh token -> MCP refresh fails with invalid_grant (client must sign in again)", async () => {
      mock.state.refreshTokens.delete("rt-bob_buyer");
      const { status, body } = await refresh(origin, clientId, bob.refresh_token);
      assert.equal(status, 400);
      assert.equal(body.error, "invalid_grant");
      const again = await refresh(origin, clientId, bob.refresh_token);
      assert.equal(again.body.error, "invalid_grant", "grant stays revoked");
    });

    await aliceConn.client.close();
    await bobConn.client.close();
  } finally {
    await sb.mf.dispose();
  }

  console.log("\nProduction worker (EBAY_ALLOW_WRITES unset: read-only)");
  const prod = await startWorker(script, "production");
  try {
    const clientId = await registerClient(prod.origin);
    const tokens = await signIn(prod.origin, clientId, "code-alice", prod.mock, "production");
    await step("production uses auth.ebay.com / api.ebay.com / apiz.ebay.com", async () => {
      assert.equal(prod.mock.state.calls.getUser, 1);
      assert.ok(tokens.expires_in >= 298 && tokens.expires_in <= 300, `TTL = eBay expires_in (600) - 300s margin, got ${tokens.expires_in}`);
    });
    const { client } = await connect(prod.origin, tokens.access_token);
    await step("production GET works", async () => {
      const r = await client.callTool(accountCall());
      assert.ok(!r.isError, text(r));
      assert.equal(JSON.parse(text(r)).sellerAccountOf, "alice_seller");
    });
    await step("spec lookup failure: call goes through unvalidated, with a note", async () => {
      const r = await client.callTool({ name: "call_ebay_api", arguments: { url: `https://api.ebay.com${ACCOUNT_PATH}`, method: "GET", specTitle: "Broken Spec", operationId: "getPrivileges" } });
      assert.ok(!r.isError, text(r));
      assert.match(text(r), /not pre-validated/);
      assert.match(text(r), /alice_seller/);
    });
    await step("spec lookup failure doesn't bypass the write block", async () => {
      const r = await client.callTool({ name: "call_ebay_api", arguments: { url: `https://api.ebay.com${ACCOUNT_PATH}`, method: "POST", specTitle: "Broken Spec", operationId: "x" } });
      assert.equal(r.isError, true);
      assert.match(text(r), /Method POST is not supported in production/);
    });
    await step("production write block: REST POST refused before any request", async () => {
      const before = prod.mock.state.calls.api.length;
      const r = await client.callTool(accountCall("POST"));
      assert.equal(r.isError, true);
      assert.match(text(r), /Method POST is not supported in production/);
      assert.equal(prod.mock.state.calls.api.length, before);
    });
    await step("production: GraphQL schema search works with the user's token", async () => {
      const r = await client.callTool({ name: "query_ebay_graphql", arguments: { prompt: "GraphQL Query to get my user" } });
      assert.ok(!r.isError, text(r));
      assert.match(text(r), /type Query/);
    });
    await step("production write block: GraphQL mutation refused", async () => {
      const r = await client.callTool({ name: "call_ebay_graphql", arguments: { query: "mutation { deleteListing(id: 1) { ok } }" } });
      assert.equal(r.isError, true);
      assert.match(text(r), /mutation operations are not allowed in production/);
    });
    await step("production: eBay 401 on discovery -> reconnect message", async () => {
      for (const t of prod.mock.state.tokens.keys()) {prod.mock.state.revoked.add(t);}
      const r = await client.callTool({ name: "query_ebay_api", arguments: { prompt: "list my orders" } });
      assert.equal(r.isError, true);
      assert.match(text(r), /Reconnect this connector/);
    });
    await client.close();
  } finally {
    await prod.mf.dispose();
  }

  console.log("\nProduction worker with EBAY_ALLOW_WRITES=true");
  const prodW = await startWorker(script, "production", { EBAY_ALLOW_WRITES: "true" });
  try {
    const clientId = await registerClient(prodW.origin);
    const tokens = await signIn(prodW.origin, clientId, "code-alice", prodW.mock, "production");
    const { client } = await connect(prodW.origin, tokens.access_token);
    await step("approval page warns that the app can make changes", async () => {
      const page = await (await fetch(`${prodW.origin}/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT_URI)}&code_challenge=abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqr&code_challenge_method=S256`)).text();
      assert.match(page, /make changes/);
    });
    await step("production REST POST goes through", async () => {
      const r = await client.callTool(accountCall("POST"));
      assert.ok(!r.isError, text(r));
      assert.equal(prodW.mock.state.calls.api.at(-1).method, "POST");
    });
    await step("production GraphQL mutation goes through", async () => {
      const r = await client.callTool({ name: "call_ebay_graphql", arguments: { query: "mutation { me { username } }" } });
      assert.ok(!r.isError, text(r));
    });
    await client.close();
  } finally {
    await prodW.mf.dispose();
  }

  console.log(`\nAll ${results.length} e2e checks passed.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
