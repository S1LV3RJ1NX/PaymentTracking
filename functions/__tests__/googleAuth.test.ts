import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import type { Env } from "../lib/types";

type GetAccessToken = (env: Env) => Promise<string>;

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SA_EMAIL = "svc@project.iam.gserviceaccount.com";
const START = new Date("2026-06-01T00:00:00Z");

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

let keyPair: CryptoKeyPair;
let escapedPem: string;
let multilinePem: string;

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function base64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function decodeJson(s: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64urlDecode(s))) as Record<string, unknown>;
}

function makeEnv(privateKey: string): Env {
  return {
    FINANCE_KV: {} as KVNamespace,
    FINANCE_R2: {} as R2Bucket,
    JWT_SECRET: "s",
    ADMIN_PASSWORD_HASH: "h",
    CA_PASSWORD_HASH: "h",
    ANTHROPIC_API_KEY: "k",
    GOOGLE_SERVICE_ACCOUNT_EMAIL: SA_EMAIL,
    GOOGLE_PRIVATE_KEY: privateKey,
    GOOGLE_SHEET_ID: "sheet",
  };
}

function tokenResponse(token: string, expiresIn = 3600) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ access_token: token, expires_in: expiresIn }),
    text: async () => "",
  };
}

async function loadModule(): Promise<GetAccessToken> {
  vi.resetModules();
  const mod = await import("../lib/google-auth");
  return mod.getAccessToken;
}

function postedAssertion(i = 0): string {
  const init = mockFetch.mock.calls[i]![1] as { body: URLSearchParams };
  const params = new URLSearchParams(init.body.toString());
  return params.get("assertion")!;
}

beforeAll(async () => {
  keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = (await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer;
  const lines = toBase64(pkcs8).match(/.{1,64}/g)!;
  const pemLines = ["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----", ""];
  multilinePem = pemLines.join("\n");
  escapedPem = pemLines.join("\\n");
});

beforeEach(() => {
  mockFetch.mockReset();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("getAccessToken", () => {
  it("posts a correctly signed JWT bearer assertion and returns the token", async () => {
    const getAccessToken = await loadModule();
    mockFetch.mockResolvedValueOnce(tokenResponse("access-1"));

    const token = await getAccessToken(makeEnv(escapedPem));

    expect(token).toBe("access-1");
    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, init] = mockFetch.mock.calls[0] as [
      string,
      { method: string; headers: Record<string, string>; body: URLSearchParams },
    ];
    expect(url).toBe(TOKEN_URL);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "Content-Type": "application/x-www-form-urlencoded" });
    const params = new URLSearchParams(init.body.toString());
    expect(params.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");

    const jwt = params.get("assertion")!;
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const [h, p, s] = parts as [string, string, string];
    for (const part of parts) expect(part).toMatch(/^[A-Za-z0-9_-]+$/);

    expect(decodeJson(h)).toEqual({ alg: "RS256", typ: "JWT" });
    const iat = Math.floor(START.getTime() / 1000);
    expect(decodeJson(p)).toEqual({
      iss: SA_EMAIL,
      scope: "https://www.googleapis.com/auth/spreadsheets",
      aud: TOKEN_URL,
      iat,
      exp: iat + 3600,
    });

    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      keyPair.publicKey,
      base64urlDecode(s),
      new TextEncoder().encode(`${h}.${p}`),
    );
    expect(valid).toBe(true);
  });

  it("accepts a PEM with real newlines", async () => {
    const getAccessToken = await loadModule();
    mockFetch.mockResolvedValueOnce(tokenResponse("access-ml"));

    expect(await getAccessToken(makeEnv(multilinePem))).toBe("access-ml");
    const [h, p, s] = postedAssertion().split(".") as [string, string, string];
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      keyPair.publicKey,
      base64urlDecode(s),
      new TextEncoder().encode(`${h}.${p}`),
    );
    expect(valid).toBe(true);
  });

  it("accepts an 'RSA PRIVATE KEY' labelled PEM wrapping PKCS#8 bytes", async () => {
    const getAccessToken = await loadModule();
    mockFetch.mockResolvedValueOnce(tokenResponse("access-rsa"));
    const rsaLabelled = escapedPem.replace(/PRIVATE KEY/g, "RSA PRIVATE KEY");

    expect(await getAccessToken(makeEnv(rsaLabelled))).toBe("access-rsa");
  });

  it("returns the cached token while it is more than 60s from expiry", async () => {
    const getAccessToken = await loadModule();
    const env = makeEnv(escapedPem);
    mockFetch.mockResolvedValueOnce(tokenResponse("cached", 3600));

    expect(await getAccessToken(env)).toBe("cached");
    vi.setSystemTime(START.getTime() + (3600 - 61) * 1000);
    expect(await getAccessToken(env)).toBe("cached");

    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("refetches once within 60s of expiry, signing with the new time", async () => {
    const getAccessToken = await loadModule();
    const env = makeEnv(escapedPem);
    mockFetch
      .mockResolvedValueOnce(tokenResponse("first", 3600))
      .mockResolvedValueOnce(tokenResponse("second", 3600));

    expect(await getAccessToken(env)).toBe("first");
    const later = START.getTime() + (3600 - 59) * 1000;
    vi.setSystemTime(later);
    expect(await getAccessToken(env)).toBe("second");

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const claims = decodeJson(postedAssertion(1).split(".")[1]!);
    expect(claims.iat).toBe(Math.floor(later / 1000));
  });

  it("respects a short expires_in from the token endpoint", async () => {
    const getAccessToken = await loadModule();
    const env = makeEnv(escapedPem);
    mockFetch
      .mockResolvedValueOnce(tokenResponse("short", 30))
      .mockResolvedValueOnce(tokenResponse("next", 3600));

    expect(await getAccessToken(env)).toBe("short");
    expect(await getAccessToken(env)).toBe("next");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("throws with status and body when the token endpoint fails, without caching", async () => {
    const getAccessToken = await loadModule();
    const env = makeEnv(escapedPem);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({}),
      text: async () => "invalid_grant",
    });

    await expect(getAccessToken(env)).rejects.toThrow(
      "Google OAuth token exchange failed: 401 invalid_grant",
    );

    mockFetch.mockResolvedValueOnce(tokenResponse("recovered"));
    expect(await getAccessToken(env)).toBe("recovered");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("rejects before calling fetch when the private key is invalid", async () => {
    const getAccessToken = await loadModule();

    await expect(
      getAccessToken(makeEnv("-----BEGIN PRIVATE KEY-----\\nAAAA\\n-----END PRIVATE KEY-----")),
    ).rejects.toThrow();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
