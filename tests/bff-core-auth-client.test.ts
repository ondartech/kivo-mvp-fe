import { describe, expect, it, vi } from "vitest";

import {
  BffCoreRefreshError,
  createBffCoreAuthClient,
} from "@/lib/server/bff/bff-core-auth-client";

const REFRESH_TOKEN = "r".repeat(48);
const ACCESS_TOKEN = "a".repeat(256);

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeClient(fetchImpl: (input: URL, init: RequestInit) => Promise<Response>, issue = vi.fn(async () => "workload-jwt")) {
  const client = createBffCoreAuthClient({
    baseUrl: "https://api.getondar.com",
    tokenProvider: { issueAccessToken: issue },
    fetch: fetchImpl,
  });
  return { client, issue };
}

describe("Core BFF refresh HTTP client", () => {
  it("calls only the BFF refresh endpoint with its dedicated workload role", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      access_token: ACCESS_TOKEN,
      refresh_token: "n".repeat(48),
      expires_in: 900,
    }));
    const { client, issue } = makeClient(fetchImpl);

    await expect(client.refresh(REFRESH_TOKEN)).resolves.toEqual({
      accessToken: ACCESS_TOKEN,
      refreshToken: "n".repeat(48),
      expiresIn: 900,
    });

    expect(issue).toHaveBeenCalledWith("bff.auth.refresh");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url.toString()).toBe("https://api.getondar.com/api/v1/bff/auth/refresh");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer workload-jwt");
    expect(JSON.parse(Buffer.from(init.body as Uint8Array).toString("utf8"))).toEqual({
      refresh_token: REFRESH_TOKEN,
    });
    expect(Buffer.from(init.body as Uint8Array).every((value) => value === 0)).toBe(true);
  });

  it("classifies workload token failure as pre-dispatch", async () => {
    const fetchImpl = vi.fn();
    const { client } = makeClient(fetchImpl, vi.fn(async () => { throw new Error("private"); }));

    await expect(client.refresh(REFRESH_TOKEN)).rejects.toMatchObject({
      kind: "PRE_DISPATCH",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("classifies Core rate limiting as retryable without exposing details", async () => {
    const { client } = makeClient(async () => jsonResponse({
      detail: { code: "RATE_LIMITED", message: "secret detail" },
    }, 429, { "Retry-After": "3" }));

    await expect(client.refresh(REFRESH_TOKEN)).rejects.toMatchObject({
      kind: "RETRYABLE",
      retryAfterSeconds: 3,
    });
  });

  it("classifies Core admission unavailability as retryable before rotation", async () => {
    const { client } = makeClient(async () => jsonResponse({
      detail: { code: "AUTH_ADMISSION_UNAVAILABLE" },
    }, 503));

    await expect(client.refresh(REFRESH_TOKEN)).rejects.toMatchObject({
      kind: "RETRYABLE",
      retryAfterSeconds: 1,
    });
  });

  it("classifies a rejected refresh credential as invalid", async () => {
    const { client } = makeClient(async () => jsonResponse({
      detail: { code: "INVALID_REFRESH_TOKEN" },
    }, 401));

    await expect(client.refresh(REFRESH_TOKEN)).rejects.toMatchObject({
      kind: "INVALID",
    });
  });

  it("classifies Core's indeterminate refresh outcome as ambiguous", async () => {
    const { client } = makeClient(async () => jsonResponse({
      detail: { code: "AUTHENTICATION_UNAVAILABLE" },
    }, 503));

    await expect(client.refresh(REFRESH_TOKEN)).rejects.toMatchObject({
      kind: "AMBIGUOUS",
    });
  });

  it("never retries a network-ambiguous refresh request", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("socket reset"); });
    const { client } = makeClient(fetchImpl);

    await expect(client.refresh(REFRESH_TOKEN)).rejects.toBeInstanceOf(BffCoreRefreshError);
    await expect(client.refresh(REFRESH_TOKEN)).rejects.toMatchObject({
      kind: "AMBIGUOUS",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("fails closed on malformed success payloads", async () => {
    const { client } = makeClient(async () => jsonResponse({
      access_token: ACCESS_TOKEN,
      refresh_token: "short",
      expires_in: 900,
      extra: "not allowed",
    }));

    await expect(client.refresh(REFRESH_TOKEN)).rejects.toMatchObject({
      kind: "AMBIGUOUS",
    });
  });
});
