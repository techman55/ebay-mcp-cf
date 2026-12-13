/**
 * HTML for the approval page and simple message pages.
 * Every client-supplied string is escaped: DCR lets anyone pick a client name.
 */
import { type ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { ApiEnvironment } from "../constant/constants.js";

export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; max-width: 34rem; margin: 3rem auto; padding: 0 1.25rem; }
  .card { border: 1px solid #8884; border-radius: 12px; padding: 1.5rem; }
  h1 { font-size: 1.35rem; margin: 0 0 .75rem; }
  h2 { font-size: 1.05rem; margin: 1.25rem 0 .4rem; }
  .muted { opacity: .75; font-size: .9rem; }
  .warn { background: #f5a62322; border-left: 3px solid #f5a623; padding: .5rem .75rem; border-radius: 4px; }
  ul.scopes { font-size: .8rem; word-break: break-all; padding-left: 1.1rem; }
  .actions { display: flex; gap: .75rem; margin-top: 1.25rem; }
  button { font: inherit; padding: .55rem 1.2rem; border-radius: 8px; border: 1px solid #8886; cursor: pointer; background: transparent; color: inherit; }
  button.primary { background: #0654ba; border-color: #0654ba; color: #fff; }
  code { font-size: .85em; }
`;

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><div class="card">${body}</div></body>
</html>`;
}

export function consentPage(details: ConsentDescription, handle: string, apiEnv: ApiEnvironment, ebayScopes: string[], allowWrites: boolean): string {
  const name = escapeHtml(details.clientName || "An MCP client");
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself, so its name is not verified.";
  const envLabel = apiEnv === ApiEnvironment.SANDBOX ? "eBay <strong>sandbox</strong>" : "eBay";
  const access = apiEnv !== ApiEnvironment.PRODUCTION
    ? ""
    : allowWrites
      ? `<p class="warn">${name} will be able to <strong>make changes</strong> to your eBay account, such as creating or editing listings and managing orders, not just read data.</p>`
      : "<p class=\"muted\">This server is read-only on production eBay: REST <code>GET</code> calls and GraphQL queries only.</p>";
  const scopes = ebayScopes.map(s => `<li>${escapeHtml(s.replace("https://api.ebay.com/oauth/api_scope", "api_scope"))}</li>`).join("");

  return layout(`Connect ${details.clientName || "MCP client"} to eBay`, `
<h1>Allow ${name} to use your eBay account?</h1>
<p>${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${details.redirectIsLoopback ? "<p class=\"warn\"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>" : ""}
<p>Next you'll sign in to ${envLabel} with your own account. ${name} will then be able to call eBay APIs as you, with these eBay permissions:</p>
<ul class="scopes">${scopes}</ul>
${access}
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <div class="actions">
    <button class="primary" name="decision" value="approve" type="submit">Continue to eBay</button>
    <button name="decision" value="deny" type="submit">Cancel</button>
  </div>
</form>`);
}

export function messagePage(title: string, message: string, status = 400): Response {
  return new Response(layout(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'",
    },
  });
}

export function homePage(origin: string, apiEnv: ApiEnvironment): Response {
  const mcpUrl = `${origin}/mcp`;
  return new Response(layout("eBay MCP server", `
<h1>eBay MCP server</h1>
<p>Remote MCP server for eBay's REST and GraphQL APIs (${apiEnv}). Each person signs in with their own eBay account.</p>
<p>Add this URL as a custom connector in claude.ai (Settings &gt; Connectors &gt; Add custom connector):</p>
<p><code>${escapeHtml(mcpUrl)}</code></p>`), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

/**
 * Privacy policy for the eBay RuName ("Your privacy policy URL"): https://<worker>/privacy
 * Describes what this server actually stores. Review it before relying on it.
 */
export function privacyPage(origin: string): Response {
  const host = escapeHtml(new URL(origin).host);
  return new Response(layout("Privacy policy", `
<h1>Privacy policy</h1>
<p class="muted">${host}</p>
<p>This service is a connector (an MCP server) that lets AI assistants such as Claude call eBay's APIs on your behalf, after you sign in to eBay and approve access.</p>
<h2>What we store</h2>
<ul>
  <li><strong>Your eBay username</strong>, to identify your connection.</li>
  <li><strong>eBay OAuth tokens</strong> (an access token and a refresh token) issued when you approve access. They are stored encrypted on Cloudflare and used only to make the eBay API calls your AI assistant requests.</li>
  <li><strong>Connection records</strong> for the apps you connect (for example claude.ai): an app ID and the tokens that app uses to reach this service.</li>
</ul>
<p>We don't store your eBay password (eBay handles sign-in), and we don't store the content of eBay API responses. Responses pass through to your AI assistant and aren't kept.</p>
<h2>How it's used and shared</h2>
<p>Your data is used only to run this connector. We don't sell it or share it with anyone, except that requests go to eBay's APIs and the service runs on Cloudflare's infrastructure, which may keep standard operational logs (such as request times and URLs). eBay API data you request is sent to the AI assistant you connected, under that assistant's own terms.</p>
<h2>Retention and removal</h2>
<p>Tokens expire on their own. eBay refresh tokens last up to about 18 months, and connections that go unused expire. To remove access at any time, disconnect the connector in your AI assistant, and revoke this app in your eBay account under Account settings &gt; Permissions (third-party app access).</p>
<h2>Contact</h2>
<p>Questions about this policy: contact the operator of ${host}.</p>`), {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
