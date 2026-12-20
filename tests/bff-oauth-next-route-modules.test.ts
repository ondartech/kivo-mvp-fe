import { beforeEach, describe, expect, it, vi } from "vitest";

const { getBffRouteRuntime } = vi.hoisted(() => ({
  getBffRouteRuntime: vi.fn(),
}));

vi.mock("@/lib/server/bff/route-runtime", () => ({ getBffRouteRuntime }));

import { POST } from "@/app/api/bff/oauth/[provider]/start/route";
import { GET } from "@/app/api/bff/oauth/[provider]/callback/route";

describe("mounted BFF OAuth route modules", () => {
  beforeEach(() => {
    getBffRouteRuntime.mockReset();
  });

  it("delegates POST initiation to the composed runtime with the route provider", async () => {
    const response = new Response(null, {
      status: 302,
      headers: { Location: "https://accounts.google.com/o/oauth2/v2/auth" },
    });
    const start = vi.fn().mockResolvedValue(response);
    getBffRouteRuntime.mockReturnValue({ oauth: { start } });

    const request = new Request("https://app.getondar.com/api/bff/oauth/google/start", {
      method: "POST",
      headers: { Origin: "https://app.getondar.com" },
    });
    const result = await POST(request, {
      params: Promise.resolve({ provider: "google" }),
    });

    expect(result).toBe(response);
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(request, "google");
  });

  it("delegates GET callback to the composed runtime with the route provider", async () => {
    const response = new Response(null, {
      status: 303,
      headers: { Location: "https://app.getondar.com/app/dashboard" },
    });
    const callback = vi.fn().mockResolvedValue(response);
    getBffRouteRuntime.mockReturnValue({ oauth: { callback } });

    const request = new Request(
      "https://app.getondar.com/api/bff/oauth/google/callback?code=one-time&state=state",
    );
    const result = await GET(request, {
      params: Promise.resolve({ provider: "google" }),
    });

    expect(result).toBe(response);
    expect(callback).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith(request, "google");
  });

  it("fails closed with a sanitized no-store response when runtime configuration fails", async () => {
    getBffRouteRuntime.mockImplementation(() => {
      throw new Error("private key diagnostic must not escape");
    });

    const request = new Request("https://app.getondar.com/api/bff/oauth/google/start", {
      method: "POST",
      headers: { Origin: "https://app.getondar.com" },
    });
    const result = await POST(request, {
      params: Promise.resolve({ provider: "google" }),
    });

    expect(result.status).toBe(503);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(result.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(await result.text()).toBe("");
  });

  it("fails closed when route parameter resolution fails", async () => {
    getBffRouteRuntime.mockReturnValue({
      oauth: { start: vi.fn(), callback: vi.fn() },
    });

    const request = new Request(
      "https://app.getondar.com/api/bff/oauth/google/callback",
    );
    const result = await GET(request, {
      params: Promise.reject(new Error("route params unavailable")),
    });

    expect(result.status).toBe(503);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(result.headers.get("Referrer-Policy")).toBe("no-referrer");
  });
});
