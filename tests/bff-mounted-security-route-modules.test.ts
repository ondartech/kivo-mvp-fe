import { beforeEach, describe, expect, it, vi } from "vitest";

const { getBffRouteRuntime } = vi.hoisted(() => ({
  getBffRouteRuntime: vi.fn(),
}));

vi.mock("@/lib/server/bff/route-runtime", () => ({ getBffRouteRuntime }));

import { GET as csrfGet } from "@/app/api/bff/csrf/route";
import { GET as proxyGet, POST as proxyPost } from "@/app/api/bff/core/[...path]/route";
import { POST as refreshPost } from "@/app/api/bff/auth/refresh/route";
import { POST as logoutPost } from "@/app/api/bff/auth/logout/route";
import { POST as loginPost } from "@/app/api/bff/auth/login/route";
import { POST as accountLinkStartPost } from "@/app/api/bff/account-link/[provider]/start/route";
import { GET as accountLinkCallbackGet } from "@/app/api/bff/account-link/[provider]/callback/route";
import { POST as googleLinkCompletePost } from "@/app/api/bff/account-link/google/complete/route";

describe("mounted BFF security route modules", () => {
  beforeEach(() => getBffRouteRuntime.mockReset());

  it("delegates CSRF bootstrap to the proxy runtime", async () => {
    const request = new Request("https://app.getondar.com/api/bff/csrf");
    const response = new Response(null, { status: 204 });
    const csrf = vi.fn().mockResolvedValue(response);
    getBffRouteRuntime.mockReturnValue({ proxy: { csrf } });

    expect(await csrfGet(request)).toBe(response);
    expect(csrf).toHaveBeenCalledWith(request);
  });

  it("delegates the catch-all proxy request and decoded route segments", async () => {
    const request = new Request("https://app.getondar.com/api/bff/core/api/v1/customers", {
      method: "POST",
    });
    const response = new Response(null, { status: 201 });
    const handle = vi.fn().mockResolvedValue(response);
    getBffRouteRuntime.mockReturnValue({ proxy: { handle } });

    expect(await proxyPost(request, {
      params: Promise.resolve({ path: ["api", "v1", "customers"] }),
    })).toBe(response);
    expect(handle).toHaveBeenCalledWith(request, ["api", "v1", "customers"]);
  });

  it("mounts GET on the proxy without bypassing the proxy handler", async () => {
    const request = new Request("https://app.getondar.com/api/bff/core/api/v1/profile");
    const response = new Response(null, { status: 200 });
    const handle = vi.fn().mockResolvedValue(response);
    getBffRouteRuntime.mockReturnValue({ proxy: { handle } });

    expect(await proxyGet(request, {
      params: Promise.resolve({ path: ["api", "v1", "profile"] }),
    })).toBe(response);
    expect(handle).toHaveBeenCalledWith(request, ["api", "v1", "profile"]);
  });

  it("delegates refresh and logout to their server-side auth handlers", async () => {
    const refreshRequest = new Request("https://app.getondar.com/api/bff/auth/refresh", {
      method: "POST",
    });
    const logoutRequest = new Request("https://app.getondar.com/api/bff/auth/logout", {
      method: "POST",
    });
    const refreshResponse = new Response(null, { status: 204 });
    const logoutResponse = new Response(null, { status: 204 });
    const refresh = vi.fn().mockResolvedValue(refreshResponse);
    const logout = vi.fn().mockResolvedValue(logoutResponse);
    getBffRouteRuntime.mockReturnValue({ auth: { refresh, logout } });

    expect(await refreshPost(refreshRequest)).toBe(refreshResponse);
    expect(await logoutPost(logoutRequest)).toBe(logoutResponse);
    expect(refresh).toHaveBeenCalledWith(refreshRequest);
    expect(logout).toHaveBeenCalledWith(logoutRequest);
  });


  it("delegates password login to the server-side credential handoff", async () => {
    const request = new Request("https://app.getondar.com/api/bff/auth/login", {
      method: "POST",
      headers: { Origin: "https://app.getondar.com", "Content-Type": "application/json" },
      body: JSON.stringify({ email: "person@example.com", password: "secret" }),
    });
    const response = new Response(JSON.stringify({ user: { id: "u1", email: "person@example.com" }, memberships: [] }));
    const login = vi.fn().mockResolvedValue(response);
    getBffRouteRuntime.mockReturnValue({ passwordLogin: { login } });

    expect(await loginPost(request)).toBe(response);
    expect(login).toHaveBeenCalledWith(request);
  });


  it("mounts dedicated account-link start, callback and Google completion handlers", async () => {
    const startRequest = new Request("https://app.getondar.com/api/bff/account-link/google/start", { method: "POST" });
    const callbackRequest = new Request("https://app.getondar.com/api/bff/account-link/microsoft/callback?code=c&state=s");
    const completeRequest = new Request("https://app.getondar.com/api/bff/account-link/google/complete?state=s", { method: "POST" });
    const start = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const callback = vi.fn().mockResolvedValue(new Response(null, { status: 303 }));
    const completeGoogle = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    getBffRouteRuntime.mockReturnValue({ accountLink: { start, callback, completeGoogle } });

    expect(await accountLinkStartPost(startRequest, { params: Promise.resolve({ provider: "google" }) })).toBe(await start.mock.results[0]?.value ?? expect.anything());
    expect(await accountLinkCallbackGet(callbackRequest, { params: Promise.resolve({ provider: "microsoft" }) })).toBeInstanceOf(Response);
    expect(await googleLinkCompletePost(completeRequest)).toBeInstanceOf(Response);
    expect(start).toHaveBeenCalledWith(startRequest, "google");
    expect(callback).toHaveBeenCalledWith(callbackRequest, "microsoft");
    expect(completeGoogle).toHaveBeenCalledWith(completeRequest);
  });

  it("returns sanitized no-store 503 when composition fails", async () => {
    getBffRouteRuntime.mockImplementation(() => {
      throw new Error("private configuration diagnostic");
    });
    const request = new Request("https://app.getondar.com/api/bff/auth/refresh", {
      method: "POST",
    });

    const response = await refreshPost(request);

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(await response.text()).toBe("");
  });
});
