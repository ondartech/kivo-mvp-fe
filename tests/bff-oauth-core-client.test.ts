import { describe, expect, it, vi } from "vitest";

import {
  BffOAuthCoreClientError,
  createBffOAuthCoreClient,
} from "@/lib/server/bff/oauth-core-client";

const BASE_URL = "https://api.getondar.com";
const REDIRECT = "https://app.getondar.com/api/auth/callback/google";
const START_RESULT = {
  authorization_url: "https://accounts.google.com/o/oauth2/v2/auth?state=state-value",
  state: "a".repeat(43),
  code_verifier: "b".repeat(64),
};
const LOGIN_RESULT = {
  access_token: "access-token",
  refresh_token: "r".repeat(64),
  expires_in: 900,
  user: { id: "user-public-id", email: "user@example.com" },
  memberships: [
    { organization_id: "org-public-id", role: "OWNER", status: "ACTIVE" },
  ],
};

function response(payload: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeFetch(...responses: Response[]) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetchMock = vi.fn(async (url: URL, init: RequestInit) => {
    calls.push({
      url,
      init: {
        ...init,
        body: init.body instanceof Uint8Array ? Buffer.from(init.body) : init.body,
      },
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return next;
  });
  return { fetchMock, calls };
}

describe("BFF Core OAuth HTTP client", () => {
  it("rejects insecure non-local Core base URLs", () => {
    expect(() =>
      createBffOAuthCoreClient({ baseUrl: "http://api.getondar.com", fetch: vi.fn() }),
    ).toThrow(BffOAuthCoreClientError);
  });

  it("starts Google OAuth with the exact server-configured BFF redirect URI", async () => {
    const mock = makeFetch(response(START_RESULT));
    const client = createBffOAuthCoreClient({ baseUrl: BASE_URL, fetch: mock.fetchMock });

    const result = await client.start("google", REDIRECT);

    expect(result).toEqual(START_RESULT);
    expect(mock.calls[0].url.toString()).toBe(
      `${BASE_URL}/api/v1/auth/google/start?redirect_uri=${encodeURIComponent(REDIRECT)}`,
    );
    expect(mock.calls[0].init.method).toBe("GET");
    expect(mock.calls[0].init.cache).toBe("no-store");
    expect(mock.calls[0].init.credentials).toBe("omit");
  });

  it("starts Microsoft OAuth through its configured Core redirect contract", async () => {
    const mock = makeFetch(response({
      ...START_RESULT,
      authorization_url: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    }));
    const client = createBffOAuthCoreClient({ baseUrl: BASE_URL, fetch: mock.fetchMock });

    await client.start("microsoft", "https://app.getondar.com/api/auth/callback/microsoft");

    expect(mock.calls[0].url.toString()).toBe(
      `${BASE_URL}/api/v1/auth/microsoft/start`,
    );
  });

  it("exchanges Google code server-side with verifier and redirect URI", async () => {
    const mock = makeFetch(response(LOGIN_RESULT));
    const client = createBffOAuthCoreClient({ baseUrl: BASE_URL, fetch: mock.fetchMock });

    const result = await client.exchange({
      provider: "google",
      code: "one-time-code",
      state: "a".repeat(43),
      codeVerifier: "b".repeat(64),
      redirectUri: REDIRECT,
    });

    expect(result).toEqual(LOGIN_RESULT);
    expect(mock.calls[0].url.toString()).toBe(`${BASE_URL}/api/v1/auth/google/exchange`);
    expect(JSON.parse(String(mock.calls[0].init.body))).toEqual({
      code: "one-time-code",
      state: "a".repeat(43),
      code_verifier: "b".repeat(64),
      redirect_uri: REDIRECT,
    });
  });

  it("exchanges Microsoft code without a caller-supplied redirect URI", async () => {
    const mock = makeFetch(response(LOGIN_RESULT));
    const client = createBffOAuthCoreClient({ baseUrl: BASE_URL, fetch: mock.fetchMock });

    await client.exchange({
      provider: "microsoft",
      code: "one-time-code",
      state: "a".repeat(43),
      codeVerifier: "b".repeat(64),
      redirectUri: "https://app.getondar.com/api/auth/callback/microsoft",
    });

    expect(mock.calls[0].url.toString()).toBe(`${BASE_URL}/api/v1/auth/microsoft/exchange`);
    expect(JSON.parse(String(mock.calls[0].init.body))).toEqual({
      code: "one-time-code",
      state: "a".repeat(43),
      code_verifier: "b".repeat(64),
    });
  });

  it("sends bearer-authenticated Core logout and accepts its 204 response", async () => {
    const mock = makeFetch(response(undefined, 204));
    const client = createBffOAuthCoreClient({ baseUrl: BASE_URL, fetch: mock.fetchMock });

    await expect(client.logout({
      accessToken: "issued-access-token",
      refreshToken: "r".repeat(64),
    })).resolves.toBeUndefined();

    expect(mock.calls[0].url.toString()).toBe(`${BASE_URL}/api/v1/auth/logout`);
    expect(new Headers(mock.calls[0].init.headers).get("Authorization")).toBe(
      "Bearer issued-access-token",
    );
    expect(JSON.parse(String(mock.calls[0].init.body))).toEqual({
      refresh_token: "r".repeat(64),
    });
  });

  it("maps account-link-required without exposing Core response details", async () => {
    const mock = makeFetch(response({
      detail: { code: "ACCOUNT_LINK_REQUIRED", message: "private provider detail" },
    }, 409));
    const client = createBffOAuthCoreClient({ baseUrl: BASE_URL, fetch: mock.fetchMock });

    await expect(client.exchange({
      provider: "google",
      code: "code",
      state: "a".repeat(43),
      codeVerifier: "b".repeat(64),
      redirectUri: REDIRECT,
    })).rejects.toMatchObject({
      name: "BffOAuthCoreClientError",
      code: "ACCOUNT_LINK_REQUIRED",
      message: "ACCOUNT_LINK_REQUIRED",
    });
  });

  it("rejects a response whose declared length exceeds the bound before reading its body", async () => {
    const oversized = makeFetch(new Response("{}", {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(65 * 1024),
      },
    }));
    const client = createBffOAuthCoreClient({
      baseUrl: BASE_URL,
      fetch: oversized.fetchMock,
    });

    await expect(client.start("google", REDIRECT)).rejects.toBeInstanceOf(
      BffOAuthCoreClientError,
    );
  });

  it("fails closed on malformed or oversized Core responses", async () => {
    const malformed = makeFetch(new Response("not-json", { status: 200 }));
    const client = createBffOAuthCoreClient({ baseUrl: BASE_URL, fetch: malformed.fetchMock });
    await expect(client.start("google", REDIRECT)).rejects.toBeInstanceOf(BffOAuthCoreClientError);

    const oversized = makeFetch(new Response("x".repeat(65 * 1024), { status: 200 }));
    const oversizedClient = createBffOAuthCoreClient({
      baseUrl: BASE_URL,
      fetch: oversized.fetchMock,
    });
    await expect(oversizedClient.start("google", REDIRECT)).rejects.toBeInstanceOf(
      BffOAuthCoreClientError,
    );
  });
});
