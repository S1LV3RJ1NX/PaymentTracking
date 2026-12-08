import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { hash } from "bcryptjs";
import { authHandler } from "../lib/mcp/authorize";
import { isAllowedClientId, isAllowedRedirectUri } from "../lib/mcp/redirects";
import type { McpEnv } from "../lib/mcp/types";

const AUTH_URL = "https://tracker.example/oauth/authorize?response_type=code&client_id=c1&state=s";

const CLAUDE_CLIENT_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";

let ownerHash: string;
let caHash: string;

beforeAll(async () => {
  ownerHash = await hash("owner-pass", 4);
  caHash = await hash("ca-pass", 4);
});

function makeEnv(
  redirectUri = "https://claude.ai/api/mcp/auth_callback",
  clientName = "Claude",
  clientId = CLAUDE_CLIENT_ID,
) {
  const provider = {
    parseAuthRequest: vi.fn().mockResolvedValue({
      responseType: "code",
      clientId,
      redirectUri,
      scope: [],
      state: "s",
    }),
    lookupClient: vi.fn().mockResolvedValue({ clientId, clientName }),
    completeAuthorization: vi
      .fn()
      .mockResolvedValue({ redirectTo: `${redirectUri}?code=abc&state=s` }),
  };
  const env = {
    ADMIN_PASSWORD_HASH: ownerHash,
    CA_PASSWORD_HASH: caHash,
    OAUTH_PROVIDER: provider,
  } as unknown as McpEnv;
  return { env, provider };
}

function post(username: string, password: string): Request {
  return new Request(AUTH_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password }),
  });
}

beforeEach(() => vi.clearAllMocks());

describe("redirect allowlist", () => {
  it("allows Claude and loopback callbacks only", () => {
    expect(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirectUri("https://claude.com/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirectUri("http://localhost:6274/oauth/callback")).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1:33418/callback")).toBe(true);
    expect(isAllowedRedirectUri("https://evil.example/callback")).toBe(false);
    expect(isAllowedRedirectUri("https://claude.ai.evil.example/cb")).toBe(false);
    expect(isAllowedRedirectUri("http://claude.ai/api/mcp/auth_callback")).toBe(false);
    expect(isAllowedRedirectUri("not a url")).toBe(false);
  });

  it("allows only Claude's published client ids", () => {
    expect(isAllowedClientId(CLAUDE_CLIENT_ID)).toBe(true);
    expect(isAllowedClientId("https://claude.ai/oauth/claude-code-client-metadata")).toBe(true);
    expect(isAllowedClientId("https://evil.example/client.json")).toBe(false);
    expect(isAllowedClientId("abc123")).toBe(false);
    expect(isAllowedClientId(null)).toBe(false);
  });
});

describe("/oauth/authorize", () => {
  it("shows the login form with the escaped client name and return host", async () => {
    const { env } = makeEnv(undefined, "<b>Claude</b>");
    const res = await authHandler.fetch(new Request(AUTH_URL), env);
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain("&lt;b&gt;Claude&lt;/b&gt; wants access");
    expect(html).toContain("<strong>claude.ai</strong>");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain(
      "form-action 'self' https://claude.ai",
    );
  });

  it("refuses apps that redirect anywhere other than Claude or loopback", async () => {
    const { env, provider } = makeEnv("https://evil.example/cb");
    const res = await authHandler.fetch(post("prathamesh", "owner-pass"), env);
    expect(res.status).toBe(400);
    expect(provider.completeAuthorization).not.toHaveBeenCalled();
  });

  it("refuses clients other than Claude", async () => {
    const { env, provider } = makeEnv(undefined, "Claude", "https://evil.example/client.json");
    const res = await authHandler.fetch(post("prathamesh", "owner-pass"), env);
    expect(res.status).toBe(400);
    expect(provider.completeAuthorization).not.toHaveBeenCalled();
  });

  it("returns 400 when the OAuth request is invalid", async () => {
    const { env, provider } = makeEnv();
    provider.parseAuthRequest.mockRejectedValueOnce(new Error("Invalid redirect URI"));
    const res = await authHandler.fetch(new Request(AUTH_URL), env);
    expect(res.status).toBe(400);
  });

  it("rejects a wrong password without authorizing", async () => {
    const { env, provider } = makeEnv();
    const res = await authHandler.fetch(post("prathamesh", "nope"), env);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("Wrong password.");
    expect(provider.completeAuthorization).not.toHaveBeenCalled();
  });

  it("rejects unknown users and empty passwords", async () => {
    const { env, provider } = makeEnv();
    expect((await authHandler.fetch(post("mallory", "owner-pass"), env)).status).toBe(401);
    expect((await authHandler.fetch(post("prathamesh", ""), env)).status).toBe(401);
    expect(provider.completeAuthorization).not.toHaveBeenCalled();
  });

  it("grants the owner read and write and redirects back to Claude", async () => {
    const { env, provider } = makeEnv();
    const res = await authHandler.fetch(post("prathamesh", "owner-pass"), env);

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      "https://claude.ai/api/mcp/auth_callback?code=abc&state=s",
    );
    expect(provider.completeAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "prathamesh",
        scope: ["read", "write"],
        props: { username: "prathamesh", role: "owner" },
      }),
    );
  });

  it("grants the CA read only", async () => {
    const { env, provider } = makeEnv();
    const res = await authHandler.fetch(post("kothari_ca", "ca-pass"), env);

    expect(res.status).toBe(302);
    expect(provider.completeAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({ scope: ["read"], props: { username: "kothari_ca", role: "ca" } }),
    );
  });

  it("does not let the CA password unlock the owner account", async () => {
    const { env, provider } = makeEnv();
    const res = await authHandler.fetch(post("prathamesh", "ca-pass"), env);
    expect(res.status).toBe(401);
    expect(provider.completeAuthorization).not.toHaveBeenCalled();
  });

  it("returns 405 for other methods and 404 for other paths", async () => {
    const { env } = makeEnv();
    expect((await authHandler.fetch(new Request(AUTH_URL, { method: "PUT" }), env)).status).toBe(
      405,
    );
    expect(
      (await authHandler.fetch(new Request("https://tracker.example/oauth/other"), env)).status,
    ).toBe(404);
  });
});
