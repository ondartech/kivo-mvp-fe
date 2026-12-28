import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cookies: vi.fn(),
  getRuntime: vi.fn(),
  redirect: vi.fn(),
  notFound: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect, notFound: mocks.notFound }));
vi.mock("@/lib/server/bff/route-runtime", () => ({ getBffRouteRuntime: mocks.getRuntime }));

import { getSession } from "@/lib/auth";
import { BFF_SESSION_COOKIE_NAME } from "@/lib/server/bff/session-contract";
import { BFF_CSRF_COOKIE_NAME } from "@/lib/server/bff/csrf-protection";

const HANDLE = "s".repeat(43);
const CSRF = "c".repeat(96);
const PRINCIPAL = {
  user: {
    id: "user-1",
    email: "person@example.com",
    first_name: "A",
    last_name: "User",
  },
  memberships: [
    { organization_id: "org-1", role: "OWNER", status: "ACTIVE" },
  ],
};

function cookieStore(values: Record<string, string> = {}) {
  return {
    get: vi.fn((name: string) => values[name] ? { value: values[name] } : undefined),
  };
}

describe("server-side BFF authentication guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BFF_ALLOWED_ORIGINS = "https://app.getondar.com";
  });

  it("does not compose the BFF runtime when no session cookie exists", async () => {
    mocks.cookies.mockResolvedValue(cookieStore());
    await expect(getSession()).resolves.toBeNull();
    expect(mocks.getRuntime).not.toHaveBeenCalled();
  });

  it("resolves only Core principal and active membership metadata through the BFF proxy", async () => {
    const proxyHandle = vi.fn(async (request: Request, path: string[]) => {
      expect(request.headers.get("cookie")).toBe(`${BFF_SESSION_COOKIE_NAME}=${HANDLE}`);
      expect(path).toEqual(["auth", "me"]);
      return new Response(JSON.stringify(PRINCIPAL), { status: 200 });
    });
    mocks.cookies.mockResolvedValue(cookieStore({ [BFF_SESSION_COOKIE_NAME]: HANDLE }));
    mocks.getRuntime.mockReturnValue({
      proxy: { handle: proxyHandle, csrf: vi.fn() },
      auth: { refresh: vi.fn() },
    });

    await expect(getSession()).resolves.toEqual(PRINCIPAL);
    expect(proxyHandle).toHaveBeenCalledTimes(1);
  });

  it("refreshes an expired Core access token server-side without exposing credentials", async () => {
    const expired = () => new Response(
      JSON.stringify({ detail: { code: "AUTHENTICATION_EXPIRED" } }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
    const proxyHandle = vi.fn()
      .mockResolvedValueOnce(expired())
      .mockResolvedValueOnce(new Response(JSON.stringify(PRINCIPAL), { status: 200 }));
    const csrf = vi.fn(async () => new Response(null, {
      status: 204,
      headers: { "Set-Cookie": `${BFF_CSRF_COOKIE_NAME}=${CSRF}; Path=/; Secure; SameSite=Lax` },
    }));
    const refresh = vi.fn(async (request: Request) => {
      expect(request.headers.get("origin")).toBe("https://app.getondar.com");
      expect(request.headers.get("x-ondar-csrf")).toBe(CSRF);
      expect(request.headers.get("cookie")).toContain(`${BFF_SESSION_COOKIE_NAME}=${HANDLE}`);
      return new Response(null, { status: 204 });
    });
    mocks.cookies.mockResolvedValue(cookieStore({ [BFF_SESSION_COOKIE_NAME]: HANDLE }));
    mocks.getRuntime.mockReturnValue({
      proxy: { handle: proxyHandle, csrf },
      auth: { refresh },
    });

    await expect(getSession()).resolves.toEqual(PRINCIPAL);
    expect(csrf).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(proxyHandle).toHaveBeenCalledTimes(2);
  });

  it("does not turn a missing or revoked BFF session into an authenticated principal", async () => {
    const proxyHandle = vi.fn(async () => new Response(
      JSON.stringify({ detail: { code: "AUTH_REQUIRED" } }),
      { status: 401 },
    ));
    mocks.cookies.mockResolvedValue(cookieStore({ [BFF_SESSION_COOKIE_NAME]: HANDLE }));
    mocks.getRuntime.mockReturnValue({
      proxy: { handle: proxyHandle, csrf: vi.fn() },
      auth: { refresh: vi.fn() },
    });

    await expect(getSession()).resolves.toBeNull();
    expect(proxyHandle).toHaveBeenCalledTimes(1);
  });
});
