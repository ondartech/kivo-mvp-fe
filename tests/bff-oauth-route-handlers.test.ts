import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { createBffOAuthRouteHandlers } from "@/lib/server/bff/oauth-route-handlers";
import type {
  BffOAuthDependencies,
  BffOAuthTransaction,
} from "@/lib/server/bff/oauth-flow";

const STATE = "s".repeat(43);
const VERIFIER = "v".repeat(64);
const CALLBACK = "https://app.getondar.com/api/auth/callback/google";
const COOKIE = `__Host-ondar_oauth_${STATE}`;
const transaction: BffOAuthTransaction = {
  version: 1,
  provider: "google",
  state: STATE,
  codeVerifier: VERIFIER,
  redirectUri: CALLBACK,
  issuedAt: 1_800_000_000,
  expiresAt: 1_800_000_600,
};

function makeDependencies(): BffOAuthDependencies {
  return {
    callbackUris: {
      google: CALLBACK,
      microsoft: "https://app.getondar.com/api/auth/callback/microsoft",
    },
    now: () => 1_800_000_100_000,
    core: {
      start: vi.fn(async () => ({
        authorization_url:
          `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=client&scope=openid%20email%20profile&redirect_uri=${encodeURIComponent(CALLBACK)}&nonce=${"n".repeat(43)}&state=${STATE}&code_challenge=${createHash("sha256").update(VERIFIER).digest("base64url")}&code_challenge_method=S256`,
        state: STATE,
        code_verifier: VERIFIER,
      })),
      exchange: vi.fn(async () => ({
        access_token: "access-token",
        refresh_token: "r".repeat(64),
        expires_in: 900,
        user: { id: "user-1", email: "user@example.com" },
        memberships: [{ organization_id: "org-1", role: "OWNER", status: "ACTIVE" }],
      })),
      logout: vi.fn(async () => undefined),
    },
    transactionProtector: {
      seal: vi.fn(async () => "x".repeat(64)),
      open: vi.fn(async () => transaction),
    },
    sessions: {
      createSession: vi.fn(async () => ({
        sessionId: "session-1",
        absoluteExpiresAt: new Date(1_800_000_100_000 + 7 * 86400_000).toISOString(),
      })),
    },
  };
}

describe("BFF OAuth route handlers", () => {
  it("redirects to the validated provider URL and sets the protected transaction cookie", async () => {
    const dependencies = makeDependencies();
    const handlers = createBffOAuthRouteHandlers(dependencies);
    const response = await handlers.start(
      new Request(CALLBACK.replace("/callback/google", "/start/google"), {
        headers: { Origin: "https://app.getondar.com" },
      }),
      "google",
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toContain("accounts.google.com");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    const cookie = response.headers.get("Set-Cookie") ?? "";
    expect(cookie).toContain(`${COOKIE}=`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
  });

  it("completes callback and redirects only to a fixed same-origin path", async () => {
    const dependencies = makeDependencies();
    const handlers = createBffOAuthRouteHandlers(dependencies);
    const response = await handlers.callback(
      new Request(`${CALLBACK}?code=one-time-code&state=${STATE}`, {
        headers: { Cookie: `${COOKIE}=${"x".repeat(64)}` },
      }),
      "google",
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("https://app.getondar.com/app/dashboard");
    expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    expect(dependencies.core.exchange).toHaveBeenCalledTimes(1);
    expect(dependencies.sessions.createSession).toHaveBeenCalledTimes(1);
  });

  it("rejects duplicate callback parameters and does not redeem the authorization code", async () => {
    const dependencies = makeDependencies();
    const handlers = createBffOAuthRouteHandlers(dependencies);
    const response = await handlers.callback(
      new Request(`${CALLBACK}?code=first&code=second&state=${STATE}`, {
        headers: { Cookie: `${COOKIE}=${"x".repeat(64)}` },
      }),
      "google",
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(
      "https://app.getondar.com/login?error=OAUTH_FAILED",
    );
    expect(dependencies.core.exchange).not.toHaveBeenCalled();
  });

  it("rejects callback requests delivered to a different origin or path", async () => {
    const dependencies = makeDependencies();
    const handlers = createBffOAuthRouteHandlers(dependencies);
    const response = await handlers.callback(
      new Request(`https://attacker.example/callback?code=code&state=${STATE}`, {
        headers: { Cookie: `${COOKIE}=${"x".repeat(64)}` },
      }),
      "google",
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(
      "https://app.getondar.com/login?error=OAUTH_FAILED",
    );
    expect(dependencies.core.exchange).not.toHaveBeenCalled();
  });

  it("rejects duplicate OAuth transaction cookies as ambiguous", async () => {
    const dependencies = makeDependencies();
    const handlers = createBffOAuthRouteHandlers(dependencies);
    const response = await handlers.callback(
      new Request(`${CALLBACK}?code=one-time-code&state=${STATE}`, {
        headers: { Cookie: `${COOKIE}=first;${COOKIE}=second` },
      }),
      "google",
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(
      "https://app.getondar.com/login?error=OAUTH_FAILED",
    );
    expect(dependencies.core.exchange).not.toHaveBeenCalled();
  });

});
