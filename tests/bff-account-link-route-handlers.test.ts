import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { createBffCsrfToken, BFF_CSRF_COOKIE_NAME } from "@/lib/server/bff/csrf-protection";
import { serializeBffCredentialPayload } from "@/lib/server/bff/credential-payload";
import { BFF_OAUTH_COOKIE_PREFIX } from "@/lib/server/bff/oauth-flow";
import { createBffAccountLinkRouteHandlers } from "@/lib/server/bff/bff-account-link-route-handlers";
import type { BffRuntime } from "@/lib/server/bff/runtime";

const NOW = 1_800_000_000_000;
const SESSION_ID = "bff-session-123";
const STATE = "raw_state_value_12345678901234567890.0123456789abcdef";
const VERIFIER = "v".repeat(64);
const CSRF_KEY = new Uint8Array(32).fill(11);
const ACCESS_TOKEN = "core-access-token";
const REDIRECTS = {
  google: "https://app.getondar.com/api/bff/account-link/google/callback",
  microsoft: "https://app.getondar.com/api/bff/account-link/microsoft/callback",
};

function sessionRuntime() {
  return {
    resolveSession: vi.fn(async () => ({ sessionId: SESSION_ID, version: 4 })),
    readCredentials: vi.fn(async () => serializeBffCredentialPayload({
      accessToken: ACCESS_TOKEN,
      refreshToken: "r".repeat(48),
      accessTokenExpiresAt: NOW + 60_000,
    })),
    createSession: vi.fn(),
  } as unknown as BffRuntime;
}

function csrfHeaders(extra: Record<string, string> = {}) {
  const token = createBffCsrfToken(SESSION_ID, CSRF_KEY, NOW);
  return {
    Origin: "https://app.getondar.com",
    "Sec-Fetch-Site": "same-origin",
    Cookie: `__Host-ondar_session=session; ${BFF_CSRF_COOKIE_NAME}=${token}`,
    "X-Ondar-CSRF": token,
    ...extra,
  };
}

function transaction(provider: "google" | "microsoft", extra: Record<string, unknown> = {}) {
  return {
    version: 1,
    provider,
    state: STATE,
    codeVerifier: VERIFIER,
    redirectUri: REDIRECTS[provider],
    issuedAt: Math.floor(NOW / 1000) - 10,
    expiresAt: Math.floor(NOW / 1000) + 590,
    purpose: "ACCOUNT_LINK",
    bffSessionId: SESSION_ID,
    credentialVersion: 3,
    ...extra,
  };
}

function handlers(overrides: {
  core?: Record<string, unknown>;
  open?: (value: string) => Promise<unknown>;
  seal?: (value: unknown) => Promise<string>;
} = {}) {
  const sessions = sessionRuntime();
  const core = {
    startGoogleLink: vi.fn(async (_accessToken: string, redirectUri: string) => {
      const challenge = createHash("sha256").update(VERIFIER).digest("base64url");
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.searchParams.set("client_id", "google-client-id");
      url.searchParams.set("state", STATE);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("nonce", "n".repeat(40));
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", "openid email profile");
      return { authorization_url: url.toString(), state: STATE, code_verifier: VERIFIER };
    }),
    startMicrosoftLink: vi.fn(async (_accessToken: string, redirectUri: string) => {
      const challenge = createHash("sha256").update(VERIFIER).digest("base64url");
      const url = new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
      url.searchParams.set("client_id", "microsoft-client-id");
      url.searchParams.set("response_type", "code");
      url.searchParams.set("response_mode", "query");
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("scope", "openid profile email");
      url.searchParams.set("state", STATE);
      url.searchParams.set("nonce", "n".repeat(40));
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      return { authorization_url: url.toString(), state: STATE, code_verifier: VERIFIER };
    }),
    completeGoogleLink: vi.fn(async () => ({ message: "Google account linked" })),
    completeMicrosoftLink: vi.fn(async () => ({ message: "Microsoft account linked" })),
    ...overrides.core,
  };
  const protector = {
    seal: vi.fn(overrides.seal ?? (async () => "protected-account-link-transaction")),
    open: vi.fn(overrides.open ?? (async () => transaction("microsoft"))),
  };
  const result = createBffAccountLinkRouteHandlers({
    sessions,
    core: core as never,
    transactionProtector: protector as never,
    callbackUris: REDIRECTS,
    allowedOrigins: ["https://app.getondar.com"],
    csrfKey: CSRF_KEY,
    now: () => NOW,
  });
  return { result, sessions, core, protector };
}

describe("BFF account-link route handlers", () => {

  it("rejects cross-origin account-link initiation before contacting Core", async () => {
    const { result, core } = handlers();
    const response = await result.start(new Request("https://app.getondar.com/api/bff/account-link/google/start", {
      method: "POST",
      headers: csrfHeaders({ Origin: "https://attacker.example" }),
    }), "google");
    expect(response.status).toBe(403);
    expect(core.startGoogleLink).not.toHaveBeenCalled();
  });


  it("rejects oversized callback URLs before resolving the BFF session", async () => {
    const { result, sessions, core } = handlers();
    const response = await result.callback(new Request(
      `${REDIRECTS.microsoft}?state=${encodeURIComponent(STATE)}&extra=${"x".repeat(8200)}`,
      { headers: { Cookie: `__Host-ondar_session=session; ${BFF_OAUTH_COOKIE_PREFIX}${STATE}=sealed` } },
    ), "microsoft");
    expect(response.status).toBe(400);
    expect(sessions.resolveSession).not.toHaveBeenCalled();
    expect(core.completeMicrosoftLink).not.toHaveBeenCalled();
  });


  it("rejects account-link initiation without a valid session-bound CSRF proof", async () => {
    const { result, core } = handlers();
    const headers = csrfHeaders();
    headers["X-Ondar-CSRF"] = "c".repeat(96);
    const response = await result.start(new Request(
      "https://app.getondar.com/api/bff/account-link/microsoft/start",
      { method: "POST", headers },
    ), "microsoft");
    expect(response.status).toBe(401);
    expect(core.startMicrosoftLink).not.toHaveBeenCalled();
  });

  it("rejects a transaction bound to a different BFF session", async () => {
    const { result, core } = handlers({
      open: async () => transaction("microsoft", { bffSessionId: "another-session" }),
    });
    const response = await result.callback(new Request(
      `${REDIRECTS.microsoft}?code=provider-code&state=${encodeURIComponent(STATE)}`,
      { headers: { Cookie: `__Host-ondar_session=session; ${BFF_OAUTH_COOKIE_PREFIX}${STATE}=sealed` } },
    ), "microsoft");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toContain("status=expired");
    expect(core.completeMicrosoftLink).not.toHaveBeenCalled();
  });

  it("starts Google linking with a session-bound protected transaction", async () => {
    const { result, core, protector } = handlers();
    const response = await result.start(new Request("https://app.getondar.com/api/bff/account-link/google/start", {
      method: "POST",
      headers: csrfHeaders(),
    }), "google");
    expect(response.status).toBe(200);
    expect(core.startGoogleLink).toHaveBeenCalledWith(ACCESS_TOKEN, REDIRECTS.google);
    expect(protector.seal).toHaveBeenCalledWith(expect.objectContaining({
      purpose: "ACCOUNT_LINK",
      bffSessionId: SESSION_ID,
      credentialVersion: 4,
      state: STATE,
    }));
    expect(response.headers.get("set-cookie")).toContain(BFF_OAUTH_COOKIE_PREFIX + STATE);
    expect(await response.json()).toHaveProperty("authorization_url");
  });


  it("starts Microsoft linking with Core's authenticated link transaction", async () => {
    const { result, core, protector } = handlers();
    const response = await result.start(new Request("https://app.getondar.com/api/bff/account-link/microsoft/start", {
      method: "POST",
      headers: csrfHeaders(),
    }), "microsoft");
    expect(response.status).toBe(200);
    expect(core.startMicrosoftLink).toHaveBeenCalledWith(ACCESS_TOKEN, REDIRECTS.microsoft);
    expect(protector.seal).toHaveBeenCalledWith(expect.objectContaining({
      provider: "microsoft",
      purpose: "ACCOUNT_LINK",
      bffSessionId: SESSION_ID,
      credentialVersion: 4,
      state: STATE,
    }));
  });

  it("completes Microsoft callback against the existing BFF session", async () => {
    const { result, sessions, core } = handlers({
      open: async () => transaction("microsoft"),
    });
    const cookie = `__Host-ondar_session=session; ${BFF_OAUTH_COOKIE_PREFIX}${STATE}=sealed`;
    const response = await result.callback(new Request(
      `${REDIRECTS.microsoft}?code=provider-code&state=${encodeURIComponent(STATE)}`,
      { headers: { Cookie: cookie } },
    ), "microsoft");
    expect(response.status).toBe(303);
    expect(core.completeMicrosoftLink).toHaveBeenCalledWith({
      accessToken: ACCESS_TOKEN,
      code: "provider-code",
      state: STATE,
      codeVerifier: VERIFIER,
    });
    expect(sessions.createSession).not.toHaveBeenCalled();
    expect(response.headers.get("location")).toContain("/app/settings/security?account_link=microsoft&status=linked");
  });



  it("rejects a generic login transaction on the account-link callback", async () => {
    const genericLoginTransaction = {
      version: 1,
      provider: "google",
      state: STATE,
      codeVerifier: VERIFIER,
      redirectUri: REDIRECTS.google,
      issuedAt: Math.floor(NOW / 1000) - 10,
      expiresAt: Math.floor(NOW / 1000) + 590,
    };
    const { result, core } = handlers({
      open: async () => genericLoginTransaction,
    });
    const response = await result.callback(new Request(
      `${REDIRECTS.google}?code=login-code&state=${encodeURIComponent(STATE)}`,
      { headers: { Cookie: `__Host-ondar_session=session; ${BFF_OAUTH_COOKIE_PREFIX}${STATE}=sealed` } },
    ), "google");

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toContain("status=expired");
    expect(core.completeMicrosoftLink).not.toHaveBeenCalled();
    expect(core.completeGoogleLink).not.toHaveBeenCalled();
  });


  it("rejects an authorization code that cannot fit the protected transaction cookie", async () => {
    const { result, protector, core } = handlers();
    const response = await result.callback(new Request(
      `${REDIRECTS.google}?code=${"c".repeat(1025)}&state=${encodeURIComponent(STATE)}`,
      { headers: { Cookie: `__Host-ondar_session=session; ${BFF_OAUTH_COOKIE_PREFIX}${STATE}=sealed` } },
    ), "google");
    expect(response.status).toBe(303);
    expect(protector.open).not.toHaveBeenCalled();
    expect(core.completeGoogleLink).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("returns Google completion state only in the URL fragment", async () => {
    const { result, protector } = handlers({
      open: async () => transaction("google"),
    });
    const response = await result.callback(new Request(
      `${REDIRECTS.google}?code=google-provider-code&state=${encodeURIComponent(STATE)}`,
      { headers: { Cookie: `__Host-ondar_session=session; ${BFF_OAUTH_COOKIE_PREFIX}${STATE}=sealed` } },
    ), "google");
    const location = new URL(response.headers.get("location")!);
    expect(response.status).toBe(303);
    expect(location.pathname).toBe("/app/settings/security");
    expect(location.searchParams.get("state")).toBeNull();
    expect(new URLSearchParams(location.hash.slice(1)).get("state")).toBe(STATE);
    expect(protector.seal).toHaveBeenCalledWith(expect.objectContaining({
      authorizationCode: "google-provider-code",
      callbackReceivedAt: Math.floor(NOW / 1000),
    }));
  });

  it("completes Google linking only with password re-authentication and the bound callback transaction", async () => {
    const pending = transaction("google", {
      authorizationCode: "google-code",
      callbackReceivedAt: Math.floor(NOW / 1000) - 2,
    });
    const { result, core, sessions } = handlers({
      open: async () => pending,
    });
    const token = createBffCsrfToken(SESSION_ID, CSRF_KEY, NOW);
    const response = await result.completeGoogle(new Request(
      "https://app.getondar.com/api/bff/account-link/google/complete",
      {
        method: "POST",
        headers: {
          Origin: "https://app.getondar.com",
          "Sec-Fetch-Site": "same-origin",
          "X-Ondar-CSRF": token,
          Cookie: `__Host-ondar_session=session; ${BFF_CSRF_COOKIE_NAME}=${token}; ${BFF_OAUTH_COOKIE_PREFIX}${STATE}=sealed`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ password: "correct-horse-battery", state: STATE }),
      },
    ));
    expect(response.status).toBe(200);
    expect(core.completeGoogleLink).toHaveBeenCalledWith({
      accessToken: ACCESS_TOKEN,
      password: "correct-horse-battery",
      code: "google-code",
      state: STATE,
      codeVerifier: VERIFIER,
      redirectUri: REDIRECTS.google,
    });
    expect(sessions.createSession).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });
});
