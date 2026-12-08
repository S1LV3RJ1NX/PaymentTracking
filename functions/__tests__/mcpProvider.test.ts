import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { McpEnv } from "../lib/mcp/types";

const constructed: Array<Record<string, unknown>> = [];
const providerFetch = vi.fn();

vi.mock("@cloudflare/workers-oauth-provider", () => ({
  OAuthProvider: vi.fn().mockImplementation((options: Record<string, unknown>) => {
    constructed.push(options);
    return { fetch: providerFetch };
  }),
}));
vi.mock("../lib/sheets", () => ({ getRows: vi.fn(), getPaymentsForExpense: vi.fn() }));
vi.mock("../lib/ocr", () => ({ extractDocument: vi.fn() }));
vi.mock("../lib/storage", () => ({ uploadToR2: vi.fn() }));

const { handleOAuthRequest, requestClientId } = await import("../lib/mcp/provider");
const { mcpApiHandler } = await import("../lib/mcp/server");

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";

function context(request: Request, env: Record<string, unknown> = { OAUTH_KV: {} }) {
  return {
    request,
    env: env as unknown as McpEnv,
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as EventContext<McpEnv, string, unknown>;
}

function tokenRequest(body: Record<string, string>, headers: Record<string, string> = {}) {
  return new Request("https://tracker.example/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  providerFetch.mockResolvedValue(new Response("ok"));
  vi.stubGlobal("Cloudflare", { compatibilityFlags: { global_fetch_strictly_public: true } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("handleOAuthRequest", () => {
  it("refuses to run without the global_fetch_strictly_public flag", async () => {
    vi.stubGlobal("Cloudflare", { compatibilityFlags: {} });
    const res = await handleOAuthRequest(context(new Request("https://tracker.example/mcp")));
    expect(res.status).toBe(503);
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("configures CIMD-only OAuth with the request origin as the resource", async () => {
    await handleOAuthRequest(context(new Request("https://cfg.example/mcp")));
    const options = constructed.find(
      (o) => (o.resourceMetadata as { resource: string }).resource === "https://cfg.example/mcp",
    )!;

    expect(options).toMatchObject({
      apiRoute: "/mcp",
      authorizeEndpoint: "/oauth/authorize",
      tokenEndpoint: "/oauth/token",
      clientIdMetadataDocumentEnabled: true,
      clientIdMetadataDocumentFallback: false,
      resourceMetadata: { authorization_servers: ["https://cfg.example"] },
    });
    expect(options).not.toHaveProperty("clientRegistrationEndpoint");
  });

  it("builds one provider per origin and reuses it", async () => {
    const before = constructed.length;
    await handleOAuthRequest(context(new Request("https://a.example/mcp")));
    await handleOAuthRequest(context(new Request("https://a.example/.well-known/x")));
    await handleOAuthRequest(context(new Request("https://b.example/mcp")));
    expect(constructed.length - before).toBe(2);
  });

  it("passes a copy of env so provider helpers don't leak across requests", async () => {
    const env = { OAUTH_KV: {} };
    await handleOAuthRequest(context(new Request("https://tracker.example/mcp"), env));
    const [, passedEnv, ctx] = providerFetch.mock.calls[0]!;
    expect(passedEnv).not.toBe(env);
    expect(passedEnv).toMatchObject(env);
    expect(typeof ctx.waitUntil).toBe("function");
  });

  it("rejects authorize requests from clients other than Claude", async () => {
    const url = `https://tracker.example/oauth/authorize?client_id=${encodeURIComponent("https://evil.example/c.json")}`;
    const res = await handleOAuthRequest(context(new Request(url)));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "invalid_client" });
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("rejects token requests from other clients, in the body or Basic auth", async () => {
    const body = await handleOAuthRequest(
      context(tokenRequest({ grant_type: "authorization_code", client_id: "abc" })),
    );
    expect(body.status).toBe(401);

    const basic = await handleOAuthRequest(
      context(
        tokenRequest(
          { grant_type: "authorization_code" },
          { authorization: `Basic ${btoa("evil-client:secret")}` },
        ),
      ),
    );
    expect(basic.status).toBe(401);
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("lets Claude's requests through with the body intact", async () => {
    const req = tokenRequest({
      grant_type: "refresh_token",
      client_id: CLAUDE,
      refresh_token: "r",
    });
    await handleOAuthRequest(context(req));
    const [forwarded] = providerFetch.mock.calls[0]!;
    expect(new URLSearchParams(await (forwarded as Request).text()).get("refresh_token")).toBe("r");
  });
});

describe("requestClientId", () => {
  it("returns null where no client is involved", async () => {
    expect(await requestClientId(new Request("https://t.example/mcp"))).toBeNull();
    expect(
      await requestClientId(new Request("https://t.example/oauth/token", { method: "GET" })),
    ).toBeNull();
    expect(
      await requestClientId(
        new Request("https://t.example/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      ),
    ).toBeNull();
  });

  it("decodes a URL-encoded client id from Basic auth", async () => {
    const req = tokenRequest(
      {},
      { authorization: `Basic ${btoa(`${encodeURIComponent(CLAUDE)}:`)}` },
    );
    expect(await requestClientId(req)).toBe(CLAUDE);
  });
});

describe("mcpApiHandler over HTTP", () => {
  async function rpc(role: "owner" | "ca", method: string, params: object = {}) {
    const req = new Request("https://tracker.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const ctx = { props: { username: "u", role } } as unknown as ExecutionContext;
    const res = await mcpApiHandler.fetch(req, {} as McpEnv, ctx);
    return { status: res.status, body: (await res.json()) as { result?: Record<string, unknown> } };
  }

  it("initializes and lists tools for the signed-in role", async () => {
    const init = await rpc("ca", "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
    expect(init.status).toBe(200);
    expect(init.body.result?.serverInfo).toMatchObject({ name: "finance-tracker" });

    const caTools = (await rpc("ca", "tools/list")).body.result?.tools as Array<{ name: string }>;
    const ownerTools = (await rpc("owner", "tools/list")).body.result?.tools as Array<{
      name: string;
    }>;
    expect(caTools.map((t) => t.name)).not.toContain("update_transaction");
    expect(ownerTools.map((t) => t.name)).toContain("update_transaction");
  });
});
