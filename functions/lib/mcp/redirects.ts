// Only Claude may connect. Claude identifies itself with a Client ID Metadata Document (CIMD)
// hosted by Anthropic, so there is no open client registration: unauthenticated callers can't
// write to KV, and nobody can register a look-alike "Claude" client to phish an owner token.
export const ALLOWED_CLIENT_IDS = [
  "https://claude.ai/oauth/mcp-oauth-client-metadata", // claude.ai, Desktop, mobile, Cowork
  "https://claude.ai/oauth/claude-code-client-metadata", // Claude Code
];

export const ALLOWED_REDIRECT_ORIGINS = ["https://claude.ai", "https://claude.com"];

export function isAllowedClientId(clientId: string | null | undefined): boolean {
  return !!clientId && ALLOWED_CLIENT_IDS.includes(clientId);
}

function isLoopback(url: URL): boolean {
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export function isAllowedRedirectUri(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  return ALLOWED_REDIRECT_ORIGINS.includes(url.origin) || isLoopback(url);
}
