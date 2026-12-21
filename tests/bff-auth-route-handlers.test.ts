import { describe, expect, it, vi } from "vitest";

import {
  BffCoreRefreshError,
} from "@/lib/server/bff/bff-core-auth-client";
import { createBffCsrfToken } from "@/lib/server/bff/csrf-protection";
import { serializeBffCredentialPayload } from "@/lib/server/bff/credential-payload";
import { createBffAuthRouteHandlers } from "@/lib/server/bff/bff-auth-route-handlers";
import type { BffRuntime } from "@/lib/server/bff/runtime";
import type { BffSessionRecord } from "@/lib/server/bff/session-contract";
import type { BffRouteResponse } from "@/lib/server/bff/session-route-boundary";

const ORIGIN = "https://app.getondar.com";
const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const HANDLE = "A".repeat(43);
const KEY = new Uint8Array(32).fill(9);
const NOW = 1_800_000_000_000;
const CSRF = createBffCsrfToken(SESSION_ID, KEY, NOW);
const OLD_CREDENTIALS = serializeBffCredentialPayload({
  accessToken: "old-access-token",
  refreshToken: "r".repeat(48),
  accessTokenExpiresAt: NOW - 1_000,
});

function record(version = 1): BffSessionRecord {
  const createdAt = new Date(NOW - 60_000).toISOString();
  return {
    sessionId: SESSION_ID,
    handleDigest: "d".repeat(64),
    credentialEnvelope: {
      version: 1,
      keyId: "credential-key",
      algorithm: "A256GCM",
      ciphertext: "C".repeat(64),
    },
    createdAt,
    lastActivityAt: createdAt,
    idleExpiresAt: new Date(NOW + 7 * 24 * 60 * 60 * 1000).toISOString(),
    absoluteExpiresAt: new Date(NOW + 7 * 24 * 60 * 60 * 1000).toISOString(),
    version,
    revokedAt: null,
    revocationReason: null,
  };
}

function post(path: string, options: { csrf?: boolean; origin?: string; body?: string } = {}) {
  const headers = new Headers({
    Origin: options.origin ?? ORIGIN,
    "Sec-Fetch-Site": "same-origin",
    Cookie: `__Host-ondar_session=${HANDLE}; __Host-ondar_csrf=${CSRF}`,
  });
  if (options.csrf !== false) headers.set("X-Ondar-CSRF", CSRF);
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  });
}

function makeHandlers(overrides: {
  session?: BffSessionRecord | null;
  claimStatus?: "ACQUIRED" | "IN_PROGRESS" | "STALE" | "OUTCOME_UNKNOWN";
  credentials?: Uint8Array | null;
  releaseResult?: boolean;
  replaceResult?: boolean;
  refreshError?: Error;
  logoutError?: Error;
  dispatchResult?: boolean;
} = {}) {
  const events: string[] = [];
  let capturedReplacement: Buffer | null = null;
  const sessions = {
    createSession: vi.fn(),
    resolveSession: vi.fn(async () => overrides.session === undefined ? record() : overrides.session),
    touchSession: vi.fn(async () => true),
    readCredentials: vi.fn(async () =>
      overrides.credentials === undefined ? Buffer.from(OLD_CREDENTIALS) : overrides.credentials,
    ),
    claimRefresh: vi.fn(async () => ({
      status: overrides.claimStatus ?? "ACQUIRED",
      leaseExpiresAt: new Date(NOW + 30_000).toISOString(),
    })),
    releaseRefresh: vi.fn(async () => overrides.releaseResult ?? true),
    replaceCredentials: vi.fn(async (_request: unknown, _attemptId: string, payload: Uint8Array) => {
      capturedReplacement = Buffer.from(payload);
      return overrides.replaceResult ?? true;
    }),
    revokeSession: vi.fn(async (_request: unknown, response: unknown, reason = "logout") => {
      events.push(`revoke:${reason}`);
      (response as BffRouteResponse).cookies.set("__Host-ondar_session", "", {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        maxAge: 0,
      });
      return true;
    }),
    dispatch: vi.fn(async (_handle: string | null, callback: (input: {
      credentialPayload: Uint8Array;
      admission: { dispatchId: string; sessionId: string; credentialVersion: number };
    }) => Promise<unknown>) => {
      events.push("admitted");
      if (overrides.dispatchResult === false) return null;
      const result = await callback({
        credentialPayload: Buffer.from(OLD_CREDENTIALS),
        admission: {
          dispatchId: "22222222-2222-4222-8222-222222222222",
          sessionId: SESSION_ID,
          credentialVersion: 1,
        },
      });
      return {
        result,
        admission: {
          dispatchId: "22222222-2222-4222-8222-222222222222",
          sessionId: SESSION_ID,
          credentialVersion: 1,
        },
      };
    }),
  } as unknown as BffRuntime;

  const core = {
    refresh: vi.fn(async () => {
      if (overrides.refreshError) throw overrides.refreshError;
      return {
        accessToken: "new-access-token",
        refreshToken: "n".repeat(48),
        expiresIn: 900,
      };
    }),
  };
  const oauth = {
    logout: vi.fn(async () => {
      events.push("core-logout");
      if (overrides.logoutError) throw overrides.logoutError;
    }),
  };
  const handlers = createBffAuthRouteHandlers({
    sessions,
    core,
    oauth,
    allowedOrigins: [ORIGIN],
    csrfKey: KEY,
    now: () => NOW,
  });
  return { handlers, sessions, core, oauth, events, getCapturedReplacement: () => capturedReplacement };
}

describe("BFF refresh and logout route handlers", () => {
  it("rotates Core credentials and atomically replaces the BFF envelope without returning tokens", async () => {
    const { handlers, sessions, core, getCapturedReplacement } = makeHandlers();

    const response = await handlers.refresh(post("/api/bff/auth/refresh"));

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(core.refresh).toHaveBeenCalledWith("r".repeat(48));
    expect(sessions.claimRefresh).toHaveBeenCalledWith(
      expect.anything(),
      1,
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    );
    expect(sessions.replaceCredentials).toHaveBeenCalledTimes(1);
    const replacement = getCapturedReplacement();
    expect(replacement).not.toBeNull();
    const parsed = JSON.parse(replacement!.toString("utf8"));
    expect(parsed.access_token).toBe("new-access-token");
    expect(parsed.refresh_token).toBe("n".repeat(48));
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("does not rotate when the access token remains valid", async () => {
    const validCredentials = serializeBffCredentialPayload({
      accessToken: "current-access-token",
      refreshToken: "r".repeat(48),
      accessTokenExpiresAt: NOW + 60_000,
    });
    const { handlers, core, sessions } = makeHandlers({ credentials: validCredentials });

    const response = await handlers.refresh(post("/api/bff/auth/refresh"));

    expect(response.status).toBe(204);
    expect(core.refresh).not.toHaveBeenCalled();
    expect(sessions.releaseRefresh).toHaveBeenCalledTimes(1);
  });

  it("returns conflict while another refresh lease is active", async () => {
    const { handlers, core, sessions } = makeHandlers({ claimStatus: "IN_PROGRESS" });

    const response = await handlers.refresh(post("/api/bff/auth/refresh"));

    expect(response.status).toBe(409);
    expect(response.headers.get("retry-after")).toBe("1");
    expect(core.refresh).not.toHaveBeenCalled();
    expect(sessions.revokeSession).not.toHaveBeenCalled();
  });

  it("releases the lease and preserves the session after Core rate limiting", async () => {
    const { handlers, core, sessions } = makeHandlers({
      refreshError: new BffCoreRefreshError("RETRYABLE", 4, 429),
    });

    const response = await handlers.refresh(post("/api/bff/auth/refresh"));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("4");
    expect(sessions.releaseRefresh).toHaveBeenCalledTimes(1);
    expect(sessions.revokeSession).not.toHaveBeenCalled();
    expect(core.refresh).toHaveBeenCalledTimes(1);
  });

  it("revokes the BFF session after an invalid Core refresh credential", async () => {
    const { handlers, sessions } = makeHandlers({
      refreshError: new BffCoreRefreshError("INVALID"),
    });

    const response = await handlers.refresh(post("/api/bff/auth/refresh"));

    expect(response.status).toBe(401);
    expect(sessions.revokeSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "security_response",
    );
    expect(response.headers.get("set-cookie")).toContain("__Host-ondar_session=");
    expect(response.headers.get("set-cookie")).toContain("__Host-ondar_csrf=");
  });

  it("revokes the BFF session after an ambiguous Core refresh outcome", async () => {
    const { handlers, sessions } = makeHandlers({
      refreshError: new BffCoreRefreshError("AMBIGUOUS"),
    });

    const response = await handlers.refresh(post("/api/bff/auth/refresh"));

    expect(response.status).toBe(503);
    expect(sessions.revokeSession).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "refresh_outcome_ambiguous",
    );
    expect(response.headers.get("set-cookie")).toContain("__Host-ondar_csrf=");
  });

  it("rejects missing CSRF proof before touching the session store", async () => {
    const { handlers, sessions } = makeHandlers();

    const response = await handlers.refresh(post("/api/bff/auth/refresh", { csrf: false }));

    expect(response.status).toBe(403);
    expect(sessions.resolveSession).toHaveBeenCalledTimes(1);
    expect(sessions.claimRefresh).not.toHaveBeenCalled();
  });

  it("rejects cross-origin refresh before touching the session store", async () => {
    const { handlers, sessions } = makeHandlers();

    const response = await handlers.refresh(post("/api/bff/auth/refresh", {
      origin: "https://attacker.example",
    }));

    expect(response.status).toBe(403);
    expect(sessions.resolveSession).not.toHaveBeenCalled();
  });

  it("revokes the BFF session before best-effort Core logout", async () => {
    const { handlers, sessions, oauth, events } = makeHandlers();

    const response = await handlers.logout(post("/api/bff/auth/logout"));

    expect(response.status).toBe(204);
    expect(events).toEqual(["admitted", "revoke:logout", "core-logout"]);
    expect(oauth.logout).toHaveBeenCalledWith({
      accessToken: "old-access-token",
      refreshToken: "r".repeat(48),
    });
    expect(sessions.revokeSession).toHaveBeenCalledTimes(1);
    expect(response.headers.get("set-cookie")).toContain("__Host-ondar_session=");
    expect(response.headers.get("set-cookie")).toContain("__Host-ondar_csrf=");
  });

  it("keeps logout successful when Core cleanup fails after durable BFF revocation", async () => {
    const { handlers, events } = makeHandlers({
      logoutError: new Error("private provider detail"),
    });

    const response = await handlers.logout(post("/api/bff/auth/logout"));

    expect(response.status).toBe(204);
    expect(events).toEqual(["admitted", "revoke:logout", "core-logout"]);
  });

  it("clears browser cookies for an already absent session without calling Core", async () => {
    const { handlers, sessions, oauth } = makeHandlers({ session: null });

    const response = await handlers.logout(post("/api/bff/auth/logout"));

    expect(response.status).toBe(204);
    expect(sessions.revokeSession).toHaveBeenCalledTimes(1);
    expect(oauth.logout).not.toHaveBeenCalled();
    expect(response.headers.get("set-cookie")).toContain("__Host-ondar_csrf=");
  });

  it("rejects request bodies so browser credentials cannot be supplied to refresh or logout", async () => {
    const { handlers, sessions } = makeHandlers();

    const refresh = await handlers.refresh(post("/api/bff/auth/refresh", { body: "refresh_token=secret" }));
    const logout = await handlers.logout(post("/api/bff/auth/logout", { body: "token=secret" }));

    expect(refresh.status).toBe(400);
    expect(logout.status).toBe(400);
    expect(sessions.resolveSession).not.toHaveBeenCalled();
  });
});
