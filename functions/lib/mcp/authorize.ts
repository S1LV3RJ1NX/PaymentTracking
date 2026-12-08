import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { verifyPassword } from "../auth";
import type { Role } from "../types";
import type { McpEnv, McpProps } from "./types";
import { isAllowedClientId, isAllowedRedirectUri } from "./redirects";

const USERS: Record<string, { label: string; role: Role }> = {
  prathamesh: { label: "Prathamesh", role: "owner" },
  kothari_ca: { label: "Kothari CA", role: "ca" },
};

// Browsers apply form-action to the redirect that follows the form POST, so the
// (already allowlisted) redirect origin must be permitted alongside 'self'.
function pageHeaders(redirectOrigin: string): HeadersInit {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self' ${redirectOrigin}`,
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderLogin(clientName: string, redirectUri: string, error?: string): Response {
  const redirect = new URL(redirectUri);
  const options = Object.entries(USERS)
    .map(([value, u]) => `<option value="${value}">${escapeHtml(u.label)}</option>`)
    .join("");
  const errorHtml = error ? `<p class="error">${escapeHtml(error)}</p>` : "";

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Connect to Finance Tracker</title>
<style>
  body { font-family: system-ui, sans-serif; background: #f5f4ef; color: #2c2c2a; display: flex; justify-content: center; padding: 48px 16px; margin: 0; }
  form { background: #fff; border: 0.5px solid #d3d1c7; border-radius: 12px; padding: 24px; width: 100%; max-width: 360px; }
  h1 { font-size: 16px; margin: 0 0 4px; }
  .sub { font-size: 13px; color: #888780; margin: 0 0 20px; }
  label { display: block; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #5f5e5a; margin: 12px 0 4px; }
  select, input { width: 100%; box-sizing: border-box; padding: 8px 10px; font-size: 14px; border: 0.5px solid #d3d1c7; border-radius: 8px; }
  button { margin-top: 20px; width: 100%; padding: 10px; font-size: 14px; font-weight: 500; color: #fff; background: #2c2c2a; border: 0; border-radius: 8px; cursor: pointer; }
  .error { background: #fbeaea; color: #a32d2d; font-size: 13px; padding: 8px 10px; border-radius: 8px; }
</style>
</head>
<body>
<form method="post">
  <h1>Connect to Finance Tracker</h1>
  <p class="sub">${escapeHtml(clientName)} wants access to your income, expenses and payments.
  After signing in you'll be sent back to <strong>${escapeHtml(redirect.host)}</strong>.</p>
  ${errorHtml}
  <label for="username">User</label>
  <select id="username" name="username">${options}</select>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required />
  <button type="submit">Sign in and allow</button>
</form>
</body>
</html>`;

  return new Response(html, { status: error ? 401 : 200, headers: pageHeaders(redirect.origin) });
}

async function clientNameFor(authReq: AuthRequest, env: McpEnv): Promise<string> {
  const client = await env.OAUTH_PROVIDER.lookupClient(authReq.clientId);
  return client?.clientName || "An app";
}

async function handleAuthorize(request: Request, env: McpEnv): Promise<Response> {
  // The form posts back to the same URL, so the OAuth parameters are re-parsed and
  // re-validated by the provider on both GET and POST rather than trusted from the form.
  let authReq: AuthRequest;
  try {
    authReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid authorization request";
    return new Response(msg, { status: 400 });
  }

  if (!isAllowedClientId(authReq.clientId) || !isAllowedRedirectUri(authReq.redirectUri)) {
    return new Response("This app is not allowed to connect to Finance Tracker.", { status: 400 });
  }

  const clientName = await clientNameFor(authReq, env);
  const render = (error?: string) => renderLogin(clientName, authReq.redirectUri, error);

  if (request.method === "GET") return render();
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const form = await request.formData();
  const username = String(form.get("username") ?? "");
  const password = String(form.get("password") ?? "");
  const user = USERS[username];

  if (!user || !password) return render("Enter your password.");

  const hash = user.role === "owner" ? env.ADMIN_PASSWORD_HASH : env.CA_PASSWORD_HASH;
  if (!(await verifyPassword(password, hash))) {
    return render("Wrong password.");
  }

  const props: McpProps = { username, role: user.role };
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: authReq,
    userId: username,
    metadata: { label: user.label },
    scope: user.role === "owner" ? ["read", "write"] : ["read"],
    props,
  });

  return Response.redirect(redirectTo, 302);
}

export const authHandler = {
  async fetch(request: Request, env: McpEnv): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/oauth/authorize") return handleAuthorize(request, env);
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<McpEnv>;
