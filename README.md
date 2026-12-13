# eBay API MCP Server on Cloudflare Workers

A remote, multi-user [MCP](https://modelcontextprotocol.io/) server for eBay's REST and GraphQL APIs, running on Cloudflare Workers. It's a port of eBay's stdio server ([`@ebay/npm-public-api-mcp`](https://github.com/eBay/npm-public-api-mcp)) with **eBay OAuth as the sign-in**:

- Each person who connects signs in to **their own eBay account**. Their tokens are stored encrypted in their own OAuth grant and never shared between users.
- The Worker holds only **app credentials** (client ID/secret, RuName). There are no global or per-deployment eBay user tokens.
- Works as a **custom connector in claude.ai**, and with any MCP client that supports streamable HTTP plus OAuth (dynamic client registration or Client ID Metadata Documents).

## Tools

The same four tools and two prompts as the upstream server:

| Tool | What it does |
|---|---|
| `query_ebay_api` | Search eBay's REST/OpenAPI specs in plain language |
| `call_ebay_api` | Call a REST endpoint (validated against its OpenAPI spec first) |
| `query_ebay_graphql` | Search eBay's GraphQL schema |
| `call_ebay_graphql` | Run a GraphQL query (validated first) |

Prompts: `interpret_user_request`, `interpret_graphql_request`.

**Writes.** `EBAY_ALLOW_WRITES` controls whether tools can change data on production eBay: REST `POST`/`PUT`/`PATCH`/`DELETE` and GraphQL mutations. This deployment has it set to `"true"`. Set it to `"false"` (or remove it) to make production read-only, so only REST `GET` and GraphQL queries go through. Sandbox always allows writes. With writes on, the approval page warns users that the app can make changes to their eBay account.

## How it works

```
claude.ai ──/mcp──▶ Worker (OAuthProvider) ──▶ EbayMCP Durable Object (one per MCP session)
    │                    │                           └─ tools call eBay with this.props.accessToken
    │   /authorize ◀─────┘ approval page
    └──▶ auth.ebay.com (sign in) ──▶ /callback ──▶ code exchange + getUser ──▶ MCP tokens issued
```

| Route | Purpose |
|---|---|
| `/mcp` | MCP, streamable HTTP. Requires an OAuth access token |
| `/authorize` | Approval page, then redirect to eBay's sign-in |
| `/callback` | eBay redirects here (your RuName's accepted URL) |
| `/token`, `/register` | OAuth token endpoint; dynamic client registration |
| `/.well-known/oauth-*` | OAuth discovery metadata |

**Tokens.** `/callback` exchanges eBay's code for a user access token (~2 h) and refresh token (~18 months), looks up the eBay username with the Commerce Identity API, and stores `{ username, accessToken, refreshToken, expiresAt }` in the grant. The MCP access token is always set to expire about 5 minutes before the eBay token. When the client refreshes, the Worker refreshes the eBay token if it has under 15 minutes left. If eBay has revoked the refresh token, the grant is revoked too and the client signs in again. If a tool call gets a 401 from eBay, the tool returns a "reconnect" message instead of failing.

**Specs aren't bundled.** eBay serves OpenAPI specs and the GraphQL schema from its hosted discovery service (`api.ebay.com/developer/mcp/...`) at runtime, so there's nothing to put in R2. The bundle is about 800 KB gzipped.

## Setup

You need a Cloudflare account and an eBay developer account with a keyset for each environment you want: **Production**, **Sandbox**, or both.

### 1. Create a RuName for each environment

eBay identifies your OAuth redirect by a **RuName** (a string like `Jane_Doe-JaneDoeA-MyApp-abcdefgh`), not a URL. The RuName's *accepted URL* is where eBay sends users back to, which must be this Worker's `/callback`.

| Environment | Worker | URL | RuName accepted URL / declined URL |
|---|---|---|---|
| Production | `ebay-mcp` | `https://ebay-mcp.techman.dev` (custom domain) | `https://ebay-mcp.techman.dev/callback` |
| Sandbox | `ebay-mcp-sandbox` | `https://ebay-mcp-sandbox.techman.workers.dev` | `https://ebay-mcp-sandbox.techman.workers.dev/callback` |

Production is served **only** on the custom domain (`workers_dev` is off), because the RuName points at one callback host and the sign-in cookies are bound to it. To use a different domain, change `routes` in `wrangler.jsonc`; the zone must be on the same Cloudflare account, with no existing DNS record for that hostname.

For **each** keyset (Production, then Sandbox):

1. Go to [developer.ebay.com/my/keys](https://developer.ebay.com/my/keys) and click **User Tokens** next to the keyset.
2. Under **Get a Token from eBay via Your Application**, click **Add eBay Redirect URL**.
3. Fill in:
   - **Display Title**: what users see on eBay's consent screen.
   - **Privacy Policy URL**: required by eBay. The Worker serves one at `https://<worker>/privacy` (for production, `https://ebay-mcp.techman.dev/privacy`). Review it, or point eBay at your own.
   - **Your auth accepted URL**: the `/callback` URL from the table.
   - **Your auth declined URL**: the same `/callback` URL. The Worker shows a "sign-in cancelled" page.
   - Make sure the redirect is set to **OAuth**, not "Auth'n'auth". The sign-in URL shown for it should start with `https://auth.ebay.com/oauth2/authorize`, not `signin.ebay.com/ws/eBayISAPI.dll`.
   - **Select OAuth Scopes** only affects eBay's preview and test link. The Worker sends its own list from `EBAY_SCOPES`, but tick the same scopes so the preview matches.
4. **Save**, then copy the **RuName** string shown in the list. That's your `EBAY_RUNAME`.

> eBay only enables a Production keyset after you either subscribe to **Marketplace Account Deletion** notifications or apply for an exemption (developer.ebay.com > Alerts & Notifications). Sandbox keysets don't need this.

### Sharing one OAuth RuName with another app

eBay may let a keyset have only one OAuth-enabled RuName. If another app already uses it (here, Neil Item Lister at `neil.jackhubbard.com`), this server can share it:

1. Set that RuName's **accepted URL** and **declined URL** to `https://ebay-mcp.techman.dev/callback`.
2. Set `EBAY_RUNAME` to that same RuName.
3. Keep `EBAY_FORWARD_CALLBACK_URL` (the other app's callback) and `EBAY_FORWARD_DECLINED_URL` in `wrangler.jsonc`.

Every eBay `state` this server creates starts with `mcp.`. A callback with that prefix is handled here; any other callback is 302-redirected to the other app's URL with eBay's query string (`code`, `state`, …) untouched. The other app keeps working unchanged: it still exchanges the code with the same RuName as `redirect_uri`. Its sign-ins now pass through this Worker, so they depend on it being up.

### 2. Choose scopes

`EBAY_SCOPES` in `wrangler.jsonc` (space-separated) is what users are asked to grant. Every scope must be enabled on your keyset: the **User Tokens** page lists them under "OAuth Scopes". Otherwise eBay rejects the sign-in with `invalid_scope`. `https://api.ebay.com/oauth/api_scope/commerce.identity.readonly` is always added, because the Worker needs it to read the username.

Production requests every scope enabled on the keyset (49 of them, copied from the portal's **Select OAuth Scopes** sign-in URL). The keyset has no `buy.*` scopes, so buyer-side data such as the watchlist (`buy.watchlist`) isn't available. Request those from eBay for the keyset, then add them here. The easiest way to refresh the list: tick scopes under **Select OAuth Scopes**, copy the OAuth sign-in URL with **See all**, and take its `scope` parameter. Sandbox and production use the same scope URLs.

Changing `EBAY_SCOPES` only affects new sign-ins: people already connected keep their old scopes until they disconnect and reconnect.

### 3. Install and set secrets

```bash
npm install
```

Each environment has its own secrets. The names are the same everywhere:

| Secret | Value |
|---|---|
| `EBAY_CLIENT_ID` | App ID (Client ID) of the keyset |
| `EBAY_CLIENT_SECRET` | Cert ID (Client Secret) of the keyset |
| `EBAY_RUNAME` | The RuName string from step 1 |
| `COOKIE_ENCRYPTION_KEY` | 32+ random characters; signs the "remember this approval" cookie |

**Production** (`ebay-mcp`, the top-level config):

```bash
npx wrangler secret put EBAY_CLIENT_ID
npx wrangler secret put EBAY_CLIENT_SECRET
npx wrangler secret put EBAY_RUNAME
openssl rand -hex 32 | npx wrangler secret put COOKIE_ENCRYPTION_KEY
```

**Sandbox** (`ebay-mcp-sandbox`):

```bash
npx wrangler secret put EBAY_CLIENT_ID --env sandbox
npx wrangler secret put EBAY_CLIENT_SECRET --env sandbox
npx wrangler secret put EBAY_RUNAME --env sandbox
openssl rand -hex 32 | npx wrangler secret put COOKIE_ENCRYPTION_KEY --env sandbox
```

Without `--env`, commands target production (the top-level config); Wrangler prints a harmless warning that other environments exist. You can also set these in the Cloudflare dashboard: Workers & Pages > the Worker > Settings > Variables and Secrets, type **Secret**.

### 4. Deploy

```bash
npm run deploy           # production  -> https://ebay-mcp.techman.dev
npm run deploy:sandbox   # sandbox     -> https://ebay-mcp-sandbox.techman.workers.dev
```

The first production deploy creates the `ebay-mcp.techman.dev` custom domain (DNS record and certificate). The certificate can take a minute or two to issue. Each environment gets its own KV namespace for OAuth data (`OAUTH_KV`). The IDs are in `wrangler.jsonc`; on a different Cloudflare account, create your own with `npx wrangler kv namespace create ebay-mcp-oauth` and swap the IDs in.

Open the Worker's root URL to check it's up. It shows the MCP URL to use.

### 5. Add it to claude.ai

1. In claude.ai, go to **Settings > Connectors > Add custom connector**.
2. Name it (for example "eBay") and enter the URL: `https://ebay-mcp.techman.dev/mcp`. For sandbox, use `https://ebay-mcp-sandbox.techman.workers.dev/mcp`.
3. Click **Connect**. You'll see this server's approval page, then eBay's sign-in. Sign in with the eBay account you want Claude to use.
4. Each person in your org connects with their own eBay account. Nobody shares tokens.

To switch eBay accounts, disconnect and connect again. eBay may sign you in automatically if you're already logged in to eBay in that browser, so sign out at ebay.com first.

## Local development

```bash
cp .dev.vars.example .dev.vars   # fill in real keyset values
npm run dev                      # http://localhost:8787, production config
npx wrangler dev --env sandbox   # sandbox config; reads .dev.vars.sandbox if present
```

eBay only redirects to the https URL registered on the RuName, so a full sign-in can't land on `localhost`. Use `wrangler dev` for everything up to the eBay redirect, and test the full sign-in on a deployed Worker (the sandbox one is a good place).

### Tests

```bash
npm run typecheck
npm test            # unit tests (vitest)
npm run test:e2e    # end-to-end: the bundled Worker in Miniflare/workerd, with eBay mocked
```

The e2e suite runs the real build through dynamic client registration, the approval page, the eBay redirect (it checks the RuName and scopes), `/callback`, and token exchange, for **two different eBay users at once**. It then checks:

- each session only ever sees its own eBay token (REST and GraphQL)
- with a forced 60-second MCP token TTL, an MCP refresh triggers an eBay refresh and the **running** session switches to the new token
- a 401 from eBay gives the "reconnect" tool message
- a revoked eBay refresh token revokes the MCP grant
- production refuses REST writes and GraphQL mutations by default, and allows them with `EBAY_ALLOW_WRITES="true"`

### Testing with MCP Inspector against a deployed Worker

```bash
npx @modelcontextprotocol/inspector
```

Choose **Streamable HTTP**, enter `https://ebay-mcp-sandbox.techman.workers.dev/mcp`, and use **Open Auth Settings > Quick OAuth Flow**. Sign in with a sandbox test user (create them at developer.ebay.com > Sandbox > Users). To check isolation, connect a second Inspector in a private window as a different test user and call `call_ebay_api` on `https://apiz.ebay.com/commerce/identity/v1/user/` from each: every session returns its own username.

### Forcing a short token lifetime

Two optional vars help exercise refresh on a deployed Worker. Add them under `vars` or with `wrangler secret put`:

| Var | Effect |
|---|---|
| `MCP_ACCESS_TOKEN_TTL_SECONDS` | Caps the MCP access token lifetime (min 60), so clients refresh often |
| `EBAY_REFRESH_THRESHOLD_SECONDS` | Refresh the eBay token on MCP refresh if it has less than this long left (default 900). Set it to `7200` to refresh at eBay on every MCP refresh |
| `EBAY_ALLOW_WRITES` | `"true"` allows writes on production eBay (set in `wrangler.jsonc`) |
| `EBAY_MCP_DEBUG` | `"true"` logs debug output (see `npx wrangler tail`) |

## Notes

- **Sandbox and discovery.** eBay's spec and GraphQL-schema services exist only on production `api.ebay.com`. If they refuse a sandbox token, `call_ebay_api` and `call_ebay_graphql` skip pre-validation (and say so) and still call the sandbox API. The two `query_*` tools return an explanatory error.
- **Token safety.** `call_ebay_api` rewrites any URL to `https://api.(sandbox.)ebay.com` (or `apiz.`), so a user's token is never sent to another host. The `Authorization` header always comes from the session and can't be overridden.
- **Logs.** `npx wrangler tail` (add `--env sandbox` for sandbox). Tokens are never logged.

### Changes from the upstream stdio server

- Transport: stdio replaced by streamable HTTP at `/mcp`, using the Cloudflare Agents SDK (`McpAgent`, one Durable Object per session).
- Auth: application-token mode, `EBAY_TOKEN_TYPE`, `EBAY_REFRESH_TOKEN` and `EBAY_REQUIRED_SCOPES` removed. eBay OAuth (authorization code) per user, via `@cloudflare/workers-oauth-provider`.
- `EBAY_API_DOC_URL_FILE` (local spec files turned into per-operation tools) removed: it reads local files, which a multi-user remote server can't do.
- Node-only dependencies replaced: axios with `fetch`, Ajv (which needs `eval`) with `@cfworker/json-schema`, the file logger with `console`. swagger-parser and dotenv removed.

## License

Apache 2.0. See [LICENSE.txt](LICENSE.txt). Based on [eBay/npm-public-api-mcp](https://github.com/eBay/npm-public-api-mcp).
