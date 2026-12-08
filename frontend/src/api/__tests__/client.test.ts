import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { AxiosError, AxiosHeaders } from "axios";
import type { AxiosAdapter, InternalAxiosRequestConfig } from "axios";
import { api, getStoredRole, isAuthenticated, logout } from "../client";

const originalLocation = window.location;

function okAdapter(captured: InternalAxiosRequestConfig[]): AxiosAdapter {
  return async (config) => {
    captured.push(config);
    return { data: { ok: true }, status: 200, statusText: "OK", headers: {}, config };
  };
}

function failingAdapter(status: number): AxiosAdapter {
  return async (config) => {
    const response = {
      data: { success: false },
      status,
      statusText: "",
      headers: {},
      config,
    };
    throw new AxiosError("Request failed", "ERR_BAD_RESPONSE", config, null, response);
  };
}

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: { href: "http://localhost/dashboard" },
  });
});

afterEach(() => {
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: originalLocation,
  });
});

describe("api instance", () => {
  it("uses /api base URL and JSON content type", async () => {
    const captured: InternalAxiosRequestConfig[] = [];
    await api.get("/ping", { adapter: okAdapter(captured) });

    expect(captured[0]!.baseURL).toBe("/api");
    expect(captured[0]!.url).toBe("/ping");
    expect(AxiosHeaders.from(captured[0]!.headers).get("Content-Type")).toBe("application/json");
  });

  it("attaches a Bearer token from localStorage", async () => {
    localStorage.setItem("token", "abc.def");
    const captured: InternalAxiosRequestConfig[] = [];
    const res = await api.get("/ping", { adapter: okAdapter(captured) });

    expect(captured[0]!.headers.Authorization).toBe("Bearer abc.def");
    expect(res.data).toEqual({ ok: true });
  });

  it("sends no Authorization header when logged out", async () => {
    const captured: InternalAxiosRequestConfig[] = [];
    await api.get("/ping", { adapter: okAdapter(captured) });

    expect(captured[0]!.headers.Authorization).toBeUndefined();
  });

  it("clears the session and redirects to /login on 401", async () => {
    localStorage.setItem("token", "expired");
    localStorage.setItem("role", "owner");

    await expect(api.get("/secret", { adapter: failingAdapter(401) })).rejects.toMatchObject({
      response: { status: 401 },
    });

    expect(localStorage.getItem("token")).toBeNull();
    expect(localStorage.getItem("role")).toBeNull();
    expect(window.location.href).toBe("/login");
  });

  it("does not reload the page when a login attempt is rejected", async () => {
    await expect(
      api.post("/auth/login", { username: "u", password: "bad" }, { adapter: failingAdapter(401) }),
    ).rejects.toMatchObject({ response: { status: 401 } });

    expect(window.location.href).toBe("http://localhost/dashboard");
  });

  it("keeps the session and does not redirect on other errors", async () => {
    localStorage.setItem("token", "valid");
    localStorage.setItem("role", "ca");

    await expect(api.get("/broken", { adapter: failingAdapter(500) })).rejects.toMatchObject({
      response: { status: 500 },
    });

    expect(localStorage.getItem("token")).toBe("valid");
    expect(localStorage.getItem("role")).toBe("ca");
    expect(window.location.href).toBe("http://localhost/dashboard");
  });

  it("passes through non-axios errors without redirecting", async () => {
    localStorage.setItem("token", "valid");
    const boom = new Error("adapter exploded");
    const adapter: AxiosAdapter = async () => {
      throw boom;
    };

    await expect(api.get("/x", { adapter })).rejects.toBe(boom);
    expect(localStorage.getItem("token")).toBe("valid");
    expect(window.location.href).toBe("http://localhost/dashboard");
  });
});

describe("auth helpers", () => {
  it("getStoredRole returns the stored role or null", () => {
    expect(getStoredRole()).toBeNull();
    localStorage.setItem("role", "owner");
    expect(getStoredRole()).toBe("owner");
    localStorage.setItem("role", "ca");
    expect(getStoredRole()).toBe("ca");
  });

  it("isAuthenticated reflects token presence", () => {
    expect(isAuthenticated()).toBe(false);
    localStorage.setItem("token", "t");
    expect(isAuthenticated()).toBe(true);
    localStorage.setItem("token", "");
    expect(isAuthenticated()).toBe(false);
  });

  it("logout clears token and role and redirects to /login", () => {
    localStorage.setItem("token", "t");
    localStorage.setItem("role", "owner");
    localStorage.setItem("unrelated", "keep");

    logout();

    expect(localStorage.getItem("token")).toBeNull();
    expect(localStorage.getItem("role")).toBeNull();
    expect(localStorage.getItem("unrelated")).toBe("keep");
    expect(window.location.href).toBe("/login");
  });
});
