import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { authHandler } from "./authorize";
import { mcpApiHandler } from "./server";
import { isAllowedClientId } from "./redirects";
import type { McpEnv } from "./types";

const ACCESS_TOKEN_TTL = 60 * 60; // 1 hour
const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60; // 30 days

// The provider needs the canonical public URL of the /mcp resource, which differs between
// local dev and production, so one provider is built (and cached) per origin.
const providers = new Map<string, OAuthProvider<McpEnv>>();

function providerFor(origin: string): OAuthProvider<McpEnv> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<McpEnv>({
      apiRoute: "/mcp",
      apiHandler: mcpApiHandler,
      defaultHandler: authHandler,
      authorizeEndpoint: "/oauth/authorize",
      tokenEndpoint: "/oauth/token",
      // No clientRegistrationEndpoint: Claude connects via its Client ID Metadata Document.
      clientIdMetadataDocumentEnabled: true,
      // Don't keep a "last good" copy of the document in KV, so requests that haven't signed
      // in never write to KV.
      clientIdMetadataDocumentFallback: false,
      scopesSupported: ["read", "write"],
      accessTokenTTL: ACCESS_TOKEN_TTL,
      refreshTokenTTL: REFRESH_TOKEN_TTL,
      resourceMetadata: {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        resource_name: "Finance Tracker",
      },
    });
    providers.set(origin, provider);
  }
  return provider;
}

/** CIMD client fetches require this flag; without it Claude can't connect at all. */
export function hasStrictPublicFetch(): boolean {
  const cf = (globalThis as { Cloudflare?: { compatibilityFlags?: Record<string, boolean> } })
    .Cloudflare;
  return cf?.compatibilityFlags?.global_fetch_strictly_public === true;
}

/**
 * The OAuth client_id of a request to the authorize or token endpoint, or null if it has none.
 * Checked before the provider runs, so arbitrary client_id URLs are never fetched.
 */
export async function requestClientId(request: Request): Promise<string | null> {
  const url = new URL(request.url);
  if (url.pathname === "/oauth/authorize") return url.searchParams.get("client_id");
  if (url.pathname !== "/oauth/token" || request.method !== "POST") return null;

  const auth = request.headers.get("authorization") ?? "";
  if (auth.toLowerCase().startsWith("basic ")) {
    try {
      const [id] = atob(auth.slice(6).trim()).split(":");
      return decodeURIComponent(id ?? "");
    } catch {
      return "";
    }
  }
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("application/x-www-form-urlencoded")) return null;
  return new URLSearchParams(await request.clone().text()).get("client_id");
}

export async function handleOAuthRequest(
  context: EventContext<McpEnv, string, unknown>,
): Promise<Response> {
  const { request } = context;

  if (!hasStrictPublicFetch()) {
    console.error("[mcp] global_fetch_strictly_public compatibility flag is not set");
    return new Response(
      "Claude connector is not configured: enable the global_fetch_strictly_public compatibility flag.",
      { status: 503 },
    );
  }

  const clientId = await requestClientId(request);
  if (clientId !== null && !isAllowedClientId(clientId)) {
    return Response.json(
      { error: "invalid_client", error_description: "Only Claude can connect to this server" },
      { status: 401 },
    );
  }

  // The provider attaches its helpers to env.OAUTH_PROVIDER only if absent, so a shared env
  // would pin every request to whichever origin's provider ran first. Use a per-request copy.
  const env = { ...context.env } as McpEnv;
  const ctx = {
    waitUntil: context.waitUntil.bind(context),
    passThroughOnException: context.passThroughOnException.bind(context),
    props: {},
  } as unknown as ExecutionContext;
  return providerFor(new URL(request.url).origin).fetch(request, env, ctx);
}
