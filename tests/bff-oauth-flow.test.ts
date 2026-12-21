import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  BFF_OAUTH_COOKIE_PREFIX,
  BFF_OAUTH_TRANSACTION_TTL_SECONDS,
  completeBffOAuth,
  startBffOAuth,
  type BffOAuthDependencies,
} from "@/lib/server/bff/oauth-flow";

const STATE = "S".repeat(43);
const VERIFIER = "v".repeat(64);
const CALLBACK = "https://app.getondar.com/api/bff/oauth/google/callback";
const NOW = 1_797_000_000_000;

function makeHarness() {
  const cookies = new Map<string, string>();
  const cookieWrites: Array<{ name: string; value: string; options: Record<string, unknown> }> = [];
  const headers = new Map<string, string>();
  const request = {
    cookies: {
      get: vi.fn((name: string) => {
        const value = cookies.get(name);
        return value === undefined ? undefined : { value };
      }),
    },
    headers: {
      get: vi.fn((name: string) => name.toLowerCase() === "origin" ? "https://app.getondar.com" : null),
    },
  };
  const response = {
    cookies: {
      set: vi.fn((name: string, value: string, options: Record<string, unknown>) => {
        cookieWrites.push({ name, value, options });
        if (options.maxAge === 0) cookies.delete(name);
        else cookies.set(name, value);
      }),
    },
    headers: {
      set: vi.fn((name: string, value: string) => headers.set(name, value)),
    },
  };
  const login = {
    access_token: "access-token-value",
    refresh_token: "r".repeat(64),
    expires_in: 900,
    user: { id: "user-1", email: "user@example.com" },
    memberships: [{ organization_id: "org-1", role: "OWNER", status: "ACTIVE" }],
  };
  const dependencies: BffOAuthDependencies = {
    callbackUris: { google: CALLBACK, microsoft: "https://app.getondar.com/api/bff/oauth/microsoft/callback" },
    now: () => NOW,
    transactionProtector: {
      seal: vi.fn(async (value) => Buffer.from(JSON.stringify(value)).toString("base64url")),
      open: vi.fn(async (value) => JSON.parse(Buffer.from(value, "base64url").toString("utf8"))),
    },
    core: {
      start: vi.fn(async () => ({
        authorization_url: `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=client&scope=openid%20email%20profile&redirect_uri=https%3A%2F%2Fapp.getondar.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&state=${STATE}&code_challenge=${createHash("sha256").update(VERIFIER).digest("base64url")}&code_challenge_method=S256`,
        state: STATE,
        code_verifier: VERIFIER,
      })),
      exchange: vi.fn(async () => login),
      logout: vi.fn(async () => undefined),
    },
    sessions: {
      createSession: vi.fn(async () => ({
        sessionId: "session-1",
        absoluteExpiresAt: new Date(NOW + 7 * 86400_000).toISOString(),
      })),
    },
  };
  return { dependencies, request, response, cookies, cookieWrites, headers, login };
}

describe("BFF server-side OAuth flow", () => {
  beforeEach(() => vi.clearAllMocks());

  it("stores PKCE state in a short-lived host-only HttpOnly cookie, not the browser response", async () => {
    const h = makeHarness();

    const result = await startBffOAuth("google", h.request, h.response, h.dependencies);

    expect(result).toEqual({
      authorizationUrl: `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=client&scope=openid%20email%20profile&redirect_uri=https%3A%2F%2Fapp.getondar.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&nonce=${"n".repeat(43)}&state=${STATE}&code_challenge=${createHash("sha256").update(VERIFIER).digest("base64url")}&code_challenge_method=S256`,
      state: STATE,
    });
    expect(h.dependencies.transactionProtector.seal).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "google",
        state: STATE,
        codeVerifier: VERIFIER,
        redirectUri: CALLBACK,
      }),
    );
    const write = h.cookieWrites[0];
    expect(write.name).toBe(BFF_OAUTH_COOKIE_PREFIX + STATE);
    expect(write.options).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: BFF_OAUTH_TRANSACTION_TTL_SECONDS,
    });
    expect(result).not.toHaveProperty("codeVerifier");
    expect(h.headers.get("Cache-Control")).toContain("no-store");
  });

  it("rejects a provider authorization URL outside the exact provider host", async () => {
    const h = makeHarness();
    vi.mocked(h.dependencies.core.start).mockResolvedValue({
      authorization_url: `https://evil.example/authorize?state=${STATE}`,
      state: STATE,
      code_verifier: VERIFIER,
    });

    await expect(
      startBffOAuth("google", h.request, h.response, h.dependencies),
    ).rejects.toMatchObject({ name: "BffOAuthFlowError" });
    expect(h.response.cookies.set).not.toHaveBeenCalled();
  });


  it("rejects an unexpected Google nonce parameter", async () => {
    const h = makeHarness();
    const original = vi.mocked(h.dependencies.core.start);
    original.mockResolvedValue({
      authorization_url: `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=client&scope=openid%20email%20profile&redirect_uri=${encodeURIComponent(CALLBACK)}&nonce=${"n".repeat(43)}&state=${STATE}&code_challenge=${createHash("sha256").update(VERIFIER).digest("base64url")}&code_challenge_method=S256`,
      state: STATE,
      code_verifier: VERIFIER,
    });
    await expect(
      startBffOAuth("google", h.request, h.response, h.dependencies),
    ).rejects.toMatchObject({ name: "BffOAuthFlowError" });
    expect(h.response.cookies.set).not.toHaveBeenCalled();
  });

  it("rejects authorization URL state that differs from the Core transaction", async () => {
    const h = makeHarness();
    vi.mocked(h.dependencies.core.start).mockResolvedValue({
      authorization_url: "https://accounts.google.com/o/oauth2/v2/auth?state=other",
      state: STATE,
      code_verifier: VERIFIER,
    });

    await expect(
      startBffOAuth("google", h.request, h.response, h.dependencies),
    ).rejects.toMatchObject({ name: "BffOAuthFlowError" });
  });

  it("redeems the callback server-side and creates a BFF session without returning Core tokens", async () => {
    const h = makeHarness();
    const started = await startBffOAuth("google", h.request, h.response, h.dependencies);

    const outcome = await completeBffOAuth(
      { provider: "google", code: "authorization-code", state: started.state },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({
      status: "authenticated",
      redirectTo: "/app/dashboard",
    });
    expect(h.dependencies.core.exchange).toHaveBeenCalledWith({
      provider: "google",
      code: "authorization-code",
      state: STATE,
      codeVerifier: VERIFIER,
      redirectUri: CALLBACK,
    });
    expect(h.dependencies.sessions.createSession).toHaveBeenCalledTimes(1);
    const [sessionInput] = vi.mocked(h.dependencies.sessions.createSession).mock.calls[0];
    const payload = JSON.parse(new TextDecoder().decode(sessionInput.credentialPayload));
    expect(payload).toMatchObject({
      version: 1,
      access_token: h.login.access_token,
      refresh_token: h.login.refresh_token,
    });
    expect(JSON.stringify(outcome)).not.toContain(h.login.access_token);
    expect(JSON.stringify(outcome)).not.toContain(h.login.refresh_token);
    expect(h.dependencies.core.logout).not.toHaveBeenCalled();
    expect(h.cookies.has(BFF_OAUTH_COOKIE_PREFIX + STATE)).toBe(false);
  });

  it("clears the OAuth transaction cookie before attempting one-time code redemption", async () => {
    const h = makeHarness();
    await startBffOAuth("google", h.request, h.response, h.dependencies);

    const setCountBeforeCallback = h.cookieWrites.length;
    vi.mocked(h.dependencies.core.exchange).mockImplementation(async () => {
      expect(h.cookies.has(BFF_OAUTH_COOKIE_PREFIX + STATE)).toBe(false);
      throw new Error("provider diagnostic");
    });

    const outcome = await completeBffOAuth(
      { provider: "google", code: "code", state: STATE },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({ status: "failed", errorCode: "OAUTH_FAILED" });
    expect(h.cookieWrites.length).toBe(setCountBeforeCallback + 1);
    expect(h.dependencies.sessions.createSession).not.toHaveBeenCalled();
  });

  it("rejects a transaction whose provider or state does not match the callback", async () => {
    const h = makeHarness();
    await startBffOAuth("google", h.request, h.response, h.dependencies);
    const outcome = await completeBffOAuth(
      { provider: "microsoft", code: "code", state: STATE },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({ status: "failed", errorCode: "OAUTH_FAILED" });
    expect(h.dependencies.core.exchange).not.toHaveBeenCalled();
  });


  it("rejects an account-link transaction on the generic login callback", async () => {
    const h = makeHarness();
    await startBffOAuth("google", h.request, h.response, h.dependencies);
    vi.mocked(h.dependencies.transactionProtector.open).mockResolvedValue({
      version: 1,
      provider: "google",
      state: STATE,
      codeVerifier: VERIFIER,
      redirectUri: CALLBACK,
      issuedAt: Math.floor(NOW / 1000) - 1,
      expiresAt: Math.floor(NOW / 1000) + 300,
      purpose: "ACCOUNT_LINK",
      bffSessionId: "existing-bff-session",
      credentialVersion: 2,
    });

    const outcome = await completeBffOAuth(
      { provider: "google", code: "account-link-code", state: STATE },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({ status: "failed", errorCode: "OAUTH_FAILED" });
    expect(h.dependencies.core.exchange).not.toHaveBeenCalled();
    expect(h.dependencies.sessions.createSession).not.toHaveBeenCalled();
  });

  it("rejects expired OAuth transactions without calling Core exchange", async () => {
    const h = makeHarness();
    await startBffOAuth("google", h.request, h.response, h.dependencies);
    h.dependencies.now = () => NOW + (BFF_OAUTH_TRANSACTION_TTL_SECONDS + 1) * 1000;

    const outcome = await completeBffOAuth(
      { provider: "google", code: "code", state: STATE },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({ status: "failed", errorCode: "OAUTH_FAILED" });
    expect(h.dependencies.core.exchange).not.toHaveBeenCalled();
  });

  it("does not disclose provider errors or echo provider-supplied error text", async () => {
    const h = makeHarness();
    await startBffOAuth("google", h.request, h.response, h.dependencies);

    const outcome = await completeBffOAuth(
      {
        provider: "google",
        state: STATE,
        providerError: "access_denied&error_description=private-provider-details",
      },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({ status: "failed", errorCode: "OAUTH_FAILED" });
    expect(JSON.stringify(outcome)).not.toContain("private-provider-details");
    expect(h.dependencies.core.exchange).not.toHaveBeenCalled();
  });

  it("maps account-link-required to a bounded outcome without leaking Core details", async () => {
    const h = makeHarness();
    await startBffOAuth("google", h.request, h.response, h.dependencies);
    vi.mocked(h.dependencies.core.exchange).mockRejectedValue(
      Object.assign(new Error("database connection string"), { code: "ACCOUNT_LINK_REQUIRED" }),
    );

    const outcome = await completeBffOAuth(
      { provider: "google", code: "code", state: STATE },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({
      status: "failed",
      errorCode: "ACCOUNT_LINK_REQUIRED",
    });
    expect(JSON.stringify(outcome)).not.toContain("database connection");
  });

  it("revokes the Core session if BFF session persistence fails after token issuance", async () => {
    const h = makeHarness();
    await startBffOAuth("google", h.request, h.response, h.dependencies);
    vi.mocked(h.dependencies.sessions.createSession).mockRejectedValue(
      new Error("database secret diagnostic"),
    );

    const outcome = await completeBffOAuth(
      { provider: "google", code: "code", state: STATE },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({ status: "failed", errorCode: "OAUTH_FAILED" });
    expect(h.dependencies.core.logout).toHaveBeenCalledWith({
      accessToken: h.login.access_token,
      refreshToken: h.login.refresh_token,
    });
    expect(JSON.stringify(outcome)).not.toContain("database secret");
  });

  it("does not attempt Core session cleanup when no BFF session has been attempted", async () => {
    const h = makeHarness();
    await startBffOAuth("google", h.request, h.response, h.dependencies);
    vi.mocked(h.dependencies.core.exchange).mockRejectedValue(new Error("exchange failed"));

    const outcome = await completeBffOAuth(
      { provider: "google", code: "code", state: STATE },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({ status: "failed", errorCode: "OAUTH_FAILED" });
    expect(h.dependencies.core.logout).not.toHaveBeenCalled();
  });

  it("redirects users without an active membership to onboarding", async () => {
    const h = makeHarness();
    vi.mocked(h.dependencies.core.exchange).mockResolvedValue({
      ...h.login,
      memberships: [],
    });
    await startBffOAuth("google", h.request, h.response, h.dependencies);

    const outcome = await completeBffOAuth(
      { provider: "google", code: "code", state: STATE },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({ status: "authenticated", redirectTo: "/onboarding" });
  });

  it("rejects invalid providers and unsafe callback URI configuration", async () => {
    const h = makeHarness();

    await expect(
      startBffOAuth("other", h.request, h.response, h.dependencies),
    ).rejects.toMatchObject({ name: "BffOAuthFlowError" });

    await expect(
      startBffOAuth("google", h.request, h.response, {
        ...h.dependencies,
        callbackUris: { google: "https://user:pass@app.getondar.com/callback", microsoft: "https://app.getondar.com/api/auth/callback/microsoft" },
      }),
    ).rejects.toMatchObject({ name: "BffOAuthFlowError" });
  });

  it("revokes Core credentials when the token response cannot be safely serialized", async () => {
    const h = makeHarness();
    vi.mocked(h.dependencies.core.exchange).mockResolvedValue({
      ...h.login,
      refresh_token: "short",
    });
    await startBffOAuth("google", h.request, h.response, h.dependencies);

    const outcome = await completeBffOAuth(
      { provider: "google", code: "code", state: STATE },
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome).toEqual({ status: "failed", errorCode: "OAUTH_FAILED" });
    expect(h.dependencies.core.logout).toHaveBeenCalledWith({
      accessToken: h.login.access_token,
      refreshToken: "short",
    });
    expect(h.dependencies.sessions.createSession).not.toHaveBeenCalled();
  });



  it("rejects OAuth initiation with cross-site Fetch Metadata", async () => {
    const h = makeHarness();
    vi.mocked(h.request.headers.get).mockImplementation((name: string) =>
      name.toLowerCase() === "origin"
        ? "https://app.getondar.com"
        : name.toLowerCase() === "sec-fetch-site"
          ? "cross-site"
          : null,
    );
    await expect(
      startBffOAuth("google", h.request, h.response, h.dependencies),
    ).rejects.toMatchObject({ name: "BffOAuthFlowError" });
    expect(h.dependencies.core.start).not.toHaveBeenCalled();
  });

  it("rejects cross-origin OAuth initiation before creating a provider transaction", async () => {
    const h = makeHarness();
    h.request.headers.get = vi.fn(() => "https://attacker.example");

    await expect(
      startBffOAuth("google", h.request, h.response, h.dependencies),
    ).rejects.toMatchObject({ name: "BffOAuthFlowError" });
    expect(h.dependencies.core.start).not.toHaveBeenCalled();
    expect(h.response.cookies.set).not.toHaveBeenCalled();
  });

  it("rejects an authorization URL whose PKCE challenge is not derived from the returned verifier", async () => {
    const h = makeHarness();
    vi.mocked(h.dependencies.core.start).mockResolvedValue({
      authorization_url: `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=client&scope=openid%20email%20profile&redirect_uri=https%3A%2F%2Fapp.getondar.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&nonce=${"n".repeat(43)}&state=${STATE}&code_challenge=wrong&code_challenge_method=S256`,
      state: STATE,
      code_verifier: VERIFIER,
    });

    await expect(
      startBffOAuth("google", h.request, h.response, h.dependencies),
    ).rejects.toMatchObject({ name: "BffOAuthFlowError" });
    expect(h.response.cookies.set).not.toHaveBeenCalled();
  });

  it("rejects duplicate OAuth state parameters in the provider authorization URL", async () => {
    const h = makeHarness();
    vi.mocked(h.dependencies.core.start).mockResolvedValue({
      authorization_url: `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=client&scope=openid%20email%20profile&redirect_uri=https%3A%2F%2Fapp.getondar.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&nonce=${"n".repeat(43)}&state=${STATE}&state=attacker&code_challenge=${createHash("sha256").update(VERIFIER).digest("base64url")}&code_challenge_method=S256`,
      state: STATE,
      code_verifier: VERIFIER,
    });

    await expect(
      startBffOAuth("google", h.request, h.response, h.dependencies),
    ).rejects.toMatchObject({ name: "BffOAuthFlowError" });
  });


  it("rejects provider authorization requests with broader or altered OIDC scopes", async () => {
    const h = makeHarness();
    vi.mocked(h.dependencies.core.start).mockResolvedValue({
      authorization_url: `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=client&scope=openid%20email%20profile%20drive&redirect_uri=https%3A%2F%2Fapp.getondar.com%2Fapi%2Fauth%2Fcallback%2Fgoogle&nonce=${"n".repeat(43)}&state=${STATE}&code_challenge=${createHash("sha256").update(VERIFIER).digest("base64url")}&code_challenge_method=S256`,
      state: STATE,
      code_verifier: VERIFIER,
    });

    await expect(
      startBffOAuth("google", h.request, h.response, h.dependencies),
    ).rejects.toMatchObject({ name: "BffOAuthFlowError" });
  });


  it("validates the Microsoft authorization endpoint and Core-configured callback URI", async () => {
    const h = makeHarness();
    const microsoftCallback = h.dependencies.callbackUris.microsoft;
    vi.mocked(h.dependencies.core.start).mockResolvedValue({
      authorization_url:
        `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=client&response_type=code&response_mode=query&scope=openid%20profile%20email&redirect_uri=${encodeURIComponent(microsoftCallback)}&state=${STATE}&nonce=${"n".repeat(43)}&code_challenge=${createHash("sha256").update(VERIFIER).digest("base64url")}&code_challenge_method=S256`,
      state: STATE,
      code_verifier: VERIFIER,
    });

    const outcome = await startBffOAuth(
      "microsoft",
      h.request,
      h.response,
      h.dependencies,
    );

    expect(outcome.authorizationUrl).toContain("login.microsoftonline.com");
    expect(h.dependencies.core.start).toHaveBeenCalledWith("microsoft", microsoftCallback);
  });

});
