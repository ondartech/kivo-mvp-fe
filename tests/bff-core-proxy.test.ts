import { describe, expect, it, vi } from "vitest";

import {
  createBffCsrfToken,
  BFF_CSRF_COOKIE_NAME,
} from "@/lib/server/bff/csrf-protection";
import { createBffCoreProxy } from "@/lib/server/bff/core-proxy";
import type { BffRuntime } from "@/lib/server/bff/runtime";

const ORIGIN = "https://app.getondar.com";
const SESSION_ID = "9c4b26f0-1c0d-4c5a-9f36-4a4e9d2a3c11";
const HANDLE = Buffer.alloc(32, 1).toString("base64url");
const KEY = new Uint8Array(32).fill(9);
const NOW = 1_797_000_000_000;

function credentialPayload(expiresAt = new Date(NOW + 600_000).toISOString()) {
  return new TextEncoder().encode(JSON.stringify({
    version: 1,
    access_token: "core-access-token",
    refresh_token: "r".repeat(64),
    access_token_expires_at: expiresAt,
  }));
}

function makeRuntime(options: { session?: boolean; expired?: boolean; touchResult?: boolean } = {}) {
  const record = options.session === false
    ? null
    : {
        sessionId: SESSION_ID,
        handleDigest: "d".repeat(64),
        credentialEnvelope: {
          version: 1 as const,
          keyId: "key-1",
          algorithm: "A256GCM",
          ciphertext: "c".repeat(64),
        },
        createdAt: new Date(NOW - 1000).toISOString(),
        lastActivityAt: new Date(NOW - 1000).toISOString(),
        idleExpiresAt: new Date(NOW + 86_400_000).toISOString(),
        absoluteExpiresAt: new Date(NOW + 7 * 86_400_000).toISOString(),
        version: 1,
        revokedAt: null,
        revocationReason: null,
      };
  const admission = {
    dispatchId: "d4c9a7d0-5a55-4d4e-9f37-0f8f7b0f2c31",
    sessionId: SESSION_ID,
    credentialVersion: 1,
  };
  const sessions = {
    createSession: vi.fn(),
    resolveSession: vi.fn(async () => record),
    touchSession: vi.fn(async () => options.touchResult ?? record !== null),
    revokeSession: vi.fn(),
    dispatch: vi.fn(async (_handle: string, callback: (input: {
      credentialPayload: Uint8Array;
      admission: typeof admission;
    }) => Promise<unknown>) => {
      const result = await callback({
        credentialPayload: credentialPayload(
          options.expired ? new Date(NOW - 1000).toISOString() : undefined,
        ),
        admission,
      });
      return { admission, result };
    }),
  };
  return { sessions: sessions as unknown as BffRuntime, raw: sessions };
}

function makeProxy(options: {
  runtime?: ReturnType<typeof makeRuntime>;
  fetch?: ReturnType<typeof vi.fn>;
  maxRequestBytes?: number;
} = {}) {
  const runtime = options.runtime ?? makeRuntime();
  const fetchMock = options.fetch ?? vi.fn(async () => new Response(
    JSON.stringify({ ok: true }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Set-Cookie": "core-session=secret",
        Location: "https://attacker.example/",
      },
    },
  ));
  const proxy = createBffCoreProxy({
    coreBaseUrl: "https://api.getondar.com",
    sessions: runtime.sessions,
    allowedOrigins: [ORIGIN],
    csrfKey: KEY,
    fetch: fetchMock as never,
    now: () => NOW,
    maxRequestBytes: options.maxRequestBytes,
  });
  return { proxy, runtime, fetchMock };
}

function sessionCookie(csrf?: string) {
  return [
    `__Host-ondar_session=${HANDLE}`,
    csrf ? `${BFF_CSRF_COOKIE_NAME}=${csrf}` : null,
  ].filter(Boolean).join("; ");
}

describe("BFF Core proxy and CSRF boundary", () => {
  it("issues a host-only readable CSRF cookie only for an active BFF session", async () => {
    const h = makeProxy();
    const response = await h.proxy.csrf(new Request(`${ORIGIN}/api/bff/csrf`, {
      headers: {
        Cookie: sessionCookie(),
        "Sec-Fetch-Site": "same-origin",
      },
    }));

    expect(response.status).toBe(204);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const cookie = response.headers.get("Set-Cookie") ?? "";
    expect(cookie).toContain(`${BFF_CSRF_COOKIE_NAME}=`);
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toContain("HttpOnly");
  });

  it("rejects CSRF bootstrap when the BFF session is absent", async () => {
    const h = makeProxy({ runtime: makeRuntime({ session: false }) });
    const response = await h.proxy.csrf(new Request(`${ORIGIN}/api/bff/csrf`, {
      headers: { "Sec-Fetch-Site": "same-origin" },
    }));

    expect(response.status).toBe(401);
    expect(response.headers.get("Set-Cookie")).toContain("__Host-ondar_session=");
  });

  it("proxies an allowed BearerAuth operation with the server-side token only", async () => {
    const h = makeProxy();
    const csrf = createBffCsrfToken(SESSION_ID, KEY, NOW);
    const request = new Request(`${ORIGIN}/api/bff/core/organizations/org-1/customers`, {
      method: "POST",
      headers: {
        Cookie: sessionCookie(csrf),
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        "X-Ondar-CSRF": csrf,
        "Content-Type": "application/json",
        "X-Request-Id": "request-123",
        "Idempotency-Key": "idem-123",
        Authorization: "Bearer attacker-controlled-token",
      },
      body: JSON.stringify({ name: "Example" }),
    });

    const response = await h.proxy.handle(request, [
      "organizations",
      "org-1",
      "customers",
    ]);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const [target, init] = h.fetchMock.mock.calls[0] as unknown as [URL, RequestInit];
    expect(target.toString()).toBe("https://api.getondar.com/api/v1/organizations/org-1/customers");
    const headers = new Headers(init.headers);
    expect(headers.get("Authorization")).toBe("Bearer core-access-token");
    expect(headers.get("Authorization")).not.toContain("attacker-controlled");
    expect(headers.get("Cookie")).toBeNull();
    expect(headers.get("X-Request-Id")).toBe("request-123");
    expect(headers.get("Idempotency-Key")).toBe("idem-123");
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("manual");
    expect(init.cache).toBe("no-store");
    expect(h.runtime.raw.touchSession).toHaveBeenCalledTimes(1);
    expect(h.runtime.raw.dispatch).toHaveBeenCalledTimes(1);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });


  it("rejects credential-like query names regardless of camelCase or separators", async () => {
    for (const name of ["accessToken", "refresh_token", "id-Token", "clientSecret", "apiKey", "codeVerifier"]) {
      const h = makeProxy();
      const request = new Request(
        `${ORIGIN}/api/bff/core/organizations/org-1/memberships?${name}=sensitive`,
        { headers: { Cookie: sessionCookie(), "Sec-Fetch-Site": "same-origin" } },
      );
      const response = await h.proxy.handle(request, ["organizations", "org-1", "memberships"]);
      expect(response.status).toBe(400);
      expect(h.fetchMock).not.toHaveBeenCalled();
      expect(h.runtime.raw.resolveSession).not.toHaveBeenCalled();
    }
  });

  it("rejects unsafe requests without an exact Origin and valid session-bound CSRF token", async () => {
    const h = makeProxy();
    const request = new Request(`${ORIGIN}/api/bff/core/organizations/org-1/customers`, {
      method: "POST",
      headers: {
        Cookie: sessionCookie(),
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Example" }),
    });

    const response = await h.proxy.handle(request, [
      "organizations",
      "org-1",
      "customers",
    ]);

    expect(response.status).toBe(403);
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.runtime.raw.dispatch).not.toHaveBeenCalled();
  });

  it("rejects same-origin state changes when the CSRF cookie/header proof is missing", async () => {
    const h = makeProxy();
    const request = new Request(`${ORIGIN}/api/bff/core/organizations/org-1/customers`, {
      method: "POST",
      headers: {
        Cookie: sessionCookie(),
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Example" }),
    });

    const response = await h.proxy.handle(request, [
      "organizations",
      "org-1",
      "customers",
    ]);

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      detail: { code: "CSRF_VALIDATION_FAILED" },
    });
    expect(h.runtime.raw.dispatch).not.toHaveBeenCalled();
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it("rejects cross-origin state-changing requests before session dispatch", async () => {
    const h = makeProxy();
    const csrf = createBffCsrfToken(SESSION_ID, KEY, NOW);
    const request = new Request(`${ORIGIN}/api/bff/core/organizations/org-1/customers`, {
      method: "POST",
      headers: {
        Cookie: sessionCookie(csrf),
        Origin: "https://attacker.example",
        "Sec-Fetch-Site": "cross-site",
        "X-Ondar-CSRF": csrf,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "Example" }),
    });

    const response = await h.proxy.handle(request, [
      "organizations",
      "org-1",
      "customers",
    ]);

    expect(response.status).toBe(403);
    expect(h.runtime.raw.dispatch).not.toHaveBeenCalled();
  });

  it("rejects oversized request bodies before touching or admitting the session", async () => {
    const h = makeProxy({ maxRequestBytes: 1024 });
    const request = new Request(`${ORIGIN}/api/bff/core/organizations/org-1/customers`, {
      method: "POST",
      headers: {
        Cookie: sessionCookie(),
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        "X-Ondar-CSRF": createBffCsrfToken(SESSION_ID, KEY, NOW),
        "Content-Type": "application/json",
        "Content-Length": "2048",
      },
      body: JSON.stringify({ data: "x".repeat(2048) }),
    });

    const response = await h.proxy.handle(request, [
      "organizations",
      "org-1",
      "customers",
    ]);

    expect(response.status).toBe(413);
    expect(h.runtime.raw.touchSession).not.toHaveBeenCalled();
    expect(h.runtime.raw.dispatch).not.toHaveBeenCalled();
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it("rejects expired Core access credentials without attempting an upstream request", async () => {
    const h = makeProxy({ runtime: makeRuntime({ expired: true }) });
    const request = new Request(`${ORIGIN}/api/bff/core/organizations/org-1/memberships`, {
      headers: {
        Cookie: sessionCookie(),
        "Sec-Fetch-Site": "same-origin",
      },
    });

    const response = await h.proxy.handle(request, [
      "organizations",
      "org-1",
      "memberships",
    ]);

    expect(response.status).toBe(401);
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it("binds the supplied catch-all segments to the actual BFF request path", async () => {
    const h = makeProxy();
    const request = new Request(`${ORIGIN}/api/bff/core/organizations/org-1/memberships`, {
      headers: { Cookie: sessionCookie(), "Sec-Fetch-Site": "same-origin" },
    });

    const response = await h.proxy.handle(request, [
      "organizations",
      "org-2",
      "memberships",
    ]);

    expect(response.status).toBe(404);
    expect(h.runtime.raw.resolveSession).not.toHaveBeenCalled();
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it("does not proxy authentication or unknown Core operations", async () => {
    const h = makeProxy();
    const request = new Request(`${ORIGIN}/api/bff/core/auth/me`, {
      headers: { Cookie: sessionCookie() },
    });

    const response = await h.proxy.handle(request, ["auth", "me"]);

    expect(response.status).toBe(404);
    expect(h.runtime.raw.resolveSession).not.toHaveBeenCalled();
    expect(h.fetchMock).not.toHaveBeenCalled();
  });

  it("does not follow or forward Core redirects", async () => {
    const fetchMock = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { Location: "https://attacker.example/" },
    }));
    const h = makeProxy({ fetch: fetchMock });
    const request = new Request(`${ORIGIN}/api/bff/core/organizations/org-1/memberships`, {
      headers: { Cookie: sessionCookie(), "Sec-Fetch-Site": "same-origin" },
    });

    const response = await h.proxy.handle(request, [
      "organizations",
      "org-1",
      "memberships",
    ]);

    expect(response.status).toBe(502);
    expect(response.headers.get("Location")).toBeNull();
  });
  it("does not treat a stale idle-touch result as final denial when dispatch admission can revalidate", async () => {
    const runtime = makeRuntime({ touchResult: false });
    const h = makeProxy({ runtime });
    const request = new Request(`${ORIGIN}/api/bff/core/organizations/org-1/memberships`, {
      headers: {
        Cookie: sessionCookie(),
        "Sec-Fetch-Site": "same-origin",
      },
    });

    const response = await h.proxy.handle(request, [
      "organizations",
      "org-1",
      "memberships",
    ]);

    expect(response.status).toBe(200);
    expect(h.runtime.raw.dispatch).toHaveBeenCalledTimes(1);
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
  });

});
