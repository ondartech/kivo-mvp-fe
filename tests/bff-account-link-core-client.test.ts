import { describe, expect, it, vi } from "vitest";

import {
  BffAccountLinkCoreClientError,
  createBffAccountLinkCoreClient,
} from "@/lib/server/bff/bff-account-link-core-client";

const BASE_URL = "https://api.getondar.com";
const REDIRECT = "https://app.getondar.com/api/bff/account-link/google/callback";
const MICROSOFT_REDIRECT = "https://app.getondar.com/api/bff/account-link/microsoft/callback";
const STATE = "raw_state_value_12345678901234567890.0123456789abcdef";
const VERIFIER = "v".repeat(64);

function response(payload: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(...responses: Response[]) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    calls.push({
      url,
      init: {
        ...init,
        body: init.body instanceof Uint8Array ? Buffer.from(init.body) : init.body,
      },
    });
    const next = responses.shift();
    if (!next) throw new Error("unexpected Core request");
    return next;
  });
  return { fetch, calls };
}

const startPayload = {
  authorization_url: "https://accounts.google.com/o/oauth2/v2/auth",
  state: STATE,
  code_verifier: VERIFIER,
};

describe("BFF account-link Core client", () => {
  it("starts Google linking with the exact BFF callback and no browser credentials", async () => {
    const mock = mockFetch(response(startPayload));
    const client = createBffAccountLinkCoreClient({ baseUrl: BASE_URL, fetch: mock.fetch });

    await expect(client.startGoogleLink("current-core-access-token", REDIRECT)).resolves.toEqual(startPayload);
    expect(mock.calls[0].url.toString()).toBe(
      `${BASE_URL}/api/v1/auth/google/link/start?redirect_uri=${encodeURIComponent(REDIRECT)}`,
    );
    expect(mock.calls[0].init.method).toBe("GET");
    expect(mock.calls[0].init.credentials).toBe("omit");
    expect(mock.calls[0].init.redirect).toBe("error");
    expect(new Headers(mock.calls[0].init.headers).get("Authorization")).toBe("Bearer current-core-access-token");
  });

  it("starts Microsoft linking with the current Core bearer session", async () => {
    const payload = {
      ...startPayload,
      authorization_url: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    };
    const mock = mockFetch(response(payload));
    const client = createBffAccountLinkCoreClient({ baseUrl: BASE_URL, fetch: mock.fetch });

    await client.startMicrosoftLink("current-core-access-token", MICROSOFT_REDIRECT);

    expect(mock.calls[0].url.toString()).toBe(`${BASE_URL}/api/v1/auth/microsoft/link/start?redirect_uri=${encodeURIComponent(MICROSOFT_REDIRECT)}`);
    expect(new Headers(mock.calls[0].init.headers).get("Authorization")).toBe(
      "Bearer current-core-access-token",
    );
  });

  it("submits Google password re-authentication and OAuth proof server-to-server", async () => {
    const mock = mockFetch(response({ message: "Google account linked" }));
    const client = createBffAccountLinkCoreClient({ baseUrl: BASE_URL, fetch: mock.fetch });

    await expect(client.completeGoogleLink({
      accessToken: "current-core-access-token",
      password: "correct-horse-battery",
      code: "one-time-google-code",
      state: STATE,
      codeVerifier: VERIFIER,
      redirectUri: REDIRECT,
    })).resolves.toEqual({ message: "Google account linked" });

    expect(mock.calls[0].url.toString()).toBe(`${BASE_URL}/api/v1/auth/google/link`);
    expect(new Headers(mock.calls[0].init.headers).get("Authorization")).toBe(
      "Bearer current-core-access-token",
    );
    expect(JSON.parse(String(mock.calls[0].init.body))).toEqual({
      password: "correct-horse-battery",
      code: "one-time-google-code",
      state: STATE,
      code_verifier: VERIFIER,
      redirect_uri: REDIRECT,
    });
  });

  it("preserves safe Core error codes and HTTP status for UI re-auth handling", async () => {
    const mock = mockFetch(response({
      detail: { code: "FRESH_AUTH_REQUIRED", message: "private server detail" },
    }, 401));
    const client = createBffAccountLinkCoreClient({ baseUrl: BASE_URL, fetch: mock.fetch });

    await expect(client.startMicrosoftLink("current-core-access-token", MICROSOFT_REDIRECT)).rejects.toMatchObject({
      name: "BffAccountLinkCoreClientError",
      status: 401,
      code: "FRESH_AUTH_REQUIRED",
      message: "Core account-link operation is temporarily unavailable",
    });
  });


  it("rejects malformed content-length and non-JSON Core responses", async () => {
    const malformed = new Response(JSON.stringify(startPayload), {
      status: 200,
      headers: { "Content-Type": "application/json", "Content-Length": "not-a-number" },
    });
    const mock = mockFetch(malformed);
    const client = createBffAccountLinkCoreClient({ baseUrl: BASE_URL, fetch: mock.fetch });
    await expect(client.startGoogleLink("current-core-access-token", REDIRECT)).rejects.toBeInstanceOf(BffAccountLinkCoreClientError);
    expect(mock.fetch).toHaveBeenCalledTimes(1);

    const nonJson = new Response(JSON.stringify(startPayload), {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });
    const second = mockFetch(nonJson);
    const secondClient = createBffAccountLinkCoreClient({ baseUrl: BASE_URL, fetch: second.fetch });
    await expect(secondClient.startGoogleLink("current-core-access-token", REDIRECT)).rejects.toBeInstanceOf(BffAccountLinkCoreClientError);
  });

  it("does not retry ambiguous Core operations", async () => {
    const mock = mockFetch(new Response("unavailable", { status: 503 }));
    const client = createBffAccountLinkCoreClient({ baseUrl: BASE_URL, fetch: mock.fetch });

    await expect(client.startMicrosoftLink("current-core-access-token", MICROSOFT_REDIRECT))
      .rejects.toBeInstanceOf(BffAccountLinkCoreClientError);
    expect(mock.fetch).toHaveBeenCalledTimes(1);
  });
});
