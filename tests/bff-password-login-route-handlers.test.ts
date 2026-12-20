import { describe, expect, it, vi } from "vitest";
import { createBffPasswordLoginRouteHandlers } from "@/lib/server/bff/bff-password-login-route-handlers";
import type { BffRuntime } from "@/lib/server/bff/runtime";

const ORIGIN = "https://app.getondar.com";
const LOGIN = {
  access_token: "access-secret",
  refresh_token: "r".repeat(48),
  expires_in: 900,
  user: { id: "user-1", email: "person@example.com" },
  memberships: [{ organization_id: "org-1", role: "OWNER", status: "ACTIVE" }],
};

function request(body = { email: "person@example.com", password: "correct horse" }, origin = ORIGIN) {
  return new Request(ORIGIN + "/api/bff/auth/login", {
    method: "POST",
    headers: {
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
      "Content-Type": "application/json",
      "X-Ondar-Login-Proof": "p".repeat(32),
      Cookie: `__Host-ondar-auth-res=${"t".repeat(80)}`,
    },
    body: JSON.stringify(body),
  });
}

describe("BFF password login route", () => {
  it("stores credentials server-side and returns only user metadata", async () => {
    const createSession = vi.fn(async (_input: unknown, response: { cookies: { set: (...args: unknown[]) => void } }) => {
      response.cookies.set("__Host-ondar_session", "opaque-handle", {
        httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 3600,
      });
      return { sessionId: "session-1", absoluteExpiresAt: new Date(Date.now() + 3600000).toISOString() };
    });
    const trustedCookie = "n".repeat(80);
    const core = { login: vi.fn(async (input: { loginProof: string | null; trustedLoginCookie: string | null }) => {
      expect(input.loginProof).toBe("p".repeat(32));
      expect(input.trustedLoginCookie).toBe("t".repeat(80));
      return { status: 200, result: LOGIN, trustedLoginCookie: trustedCookie };
    }) };
    const handlers = createBffPasswordLoginRouteHandlers({
      core,
      cleanup: { logout: vi.fn() },
      sessions: { createSession } as unknown as BffRuntime,
      allowedOrigins: [ORIGIN],
    });

    const response = await handlers.login(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ user: LOGIN.user, memberships: LOGIN.memberships });
    expect(JSON.stringify(body)).not.toContain("access-secret");
    expect(JSON.stringify(body)).not.toContain("refresh_token");
    expect(response.headers.get("set-cookie")).toContain("HttpOnly");
    expect(response.headers.get("set-cookie")).toContain("__Host-ondar-auth-res=" + trustedCookie);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(createSession).toHaveBeenCalledTimes(1);
    const payload = createSession.mock.calls[0][0] as { credentialPayload: Uint8Array };
    expect(new TextDecoder().decode(payload.credentialPayload)).toContain("access-secret");
  });

  it("rejects cross-origin requests before calling Core", async () => {
    const core = { login: vi.fn() };
    const handlers = createBffPasswordLoginRouteHandlers({
      core: core as never,
      cleanup: { logout: vi.fn() },
      sessions: {} as BffRuntime,
      allowedOrigins: [ORIGIN],
    });
    const response = await handlers.login(request(undefined, "https://attacker.example"));
    expect(response.status).toBe(403);
    expect(core.login).not.toHaveBeenCalled();
  });

  it("preserves safe Core admission status and retry metadata", async () => {
    const core = { login: vi.fn(async () => ({
      status: 429,
      error: { code: "LOGIN_CHALLENGE_REQUIRED", message: "Complete verification.", retryAfter: "7" },
    })) };
    const handlers = createBffPasswordLoginRouteHandlers({
      core,
      cleanup: { logout: vi.fn() },
      sessions: {} as BffRuntime,
      allowedOrigins: [ORIGIN],
    });
    const response = await handlers.login(request());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
    expect(await response.json()).toEqual({
      error: { code: "LOGIN_CHALLENGE_REQUIRED", message: "Complete verification." },
    });
  });


  it("attempts Core credential cleanup when durable BFF session creation fails", async () => {
    const logout = vi.fn().mockResolvedValue(undefined);
    const core = { login: vi.fn(async () => ({ status: 200, result: LOGIN })) };
    const handlers = createBffPasswordLoginRouteHandlers({
      core,
      cleanup: { logout },
      sessions: { createSession: vi.fn().mockRejectedValue(new Error("store unavailable")) } as unknown as BffRuntime,
      allowedOrigins: [ORIGIN],
    });
    const response = await handlers.login(request());
    expect(response.status).toBe(503);
    expect(logout).toHaveBeenCalledWith({
      accessToken: LOGIN.access_token,
      refreshToken: LOGIN.refresh_token,
    });
    expect(await response.text()).not.toContain("access-secret");
  });

  it("rejects malformed input without dispatching to Core", async () => {
    const core = { login: vi.fn() };
    const handlers = createBffPasswordLoginRouteHandlers({
      core: core as never,
      cleanup: { logout: vi.fn() },
      sessions: {} as BffRuntime,
      allowedOrigins: [ORIGIN],
    });
    const response = await handlers.login(request({ email: "person@example.com", password: "x", extra: true } as never));
    expect(response.status).toBe(400);
    expect(core.login).not.toHaveBeenCalled();
  });
});
