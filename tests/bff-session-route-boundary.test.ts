import { describe, expect, it, vi } from "vitest";

import {
  BFF_SESSION_COOKIE_NAME,
  createBffSessionHandle,
  type BffSessionRecord,
  type BffSessionStore,
} from "@/lib/server/bff/session-contract";
import {
  BffSessionStoreUnavailableError,
  type BffSessionDependencies,
} from "@/lib/server/bff/session-service";
import {
  createBffSessionForResponse,
  resolveBffSessionFromRequest,
  revokeBffSessionFromRequest,
} from "@/lib/server/bff/session-route-boundary";

const NOW = new Date("2026-12-19T10:00:00.000Z");
const PAYLOAD = new TextEncoder().encode(
  JSON.stringify({
    access_token: "core-access-secret",
    refresh_token: "core-refresh-secret",
    expires_at: "2026-12-26T10:00:00.000Z",
  }),
);

function makeDependencies(
  overrides: Partial<BffSessionStore> = {},
): BffSessionDependencies & { store: BffSessionStore } {
  let saved: BffSessionRecord | null = null;
  const store: BffSessionStore = {
    create: vi.fn(async (input) => {
      saved = {
        sessionId: input.sessionId,
        handleDigest: input.handleDigest,
        credentialEnvelope: input.credentialEnvelope,
        createdAt: NOW.toISOString(),
        lastActivityAt: NOW.toISOString(),
        idleExpiresAt: new Date(
          NOW.getTime() + input.idleTtlSeconds * 1000,
        ).toISOString(),
        absoluteExpiresAt: input.absoluteExpiresAt,
        version: 1,
        revokedAt: null,
        revocationReason: null,
      };
      return saved as BffSessionRecord;
    }),
    findActiveByDigest: vi.fn(async (digest) =>
      saved?.handleDigest === digest && saved.revokedAt === null ? saved : null,
    ),
    replaceCredentials: vi.fn(async () => true),
    touch: vi.fn(async () => true),
    revoke: vi.fn(async (sessionId, reason) => {
      if (!saved || saved.sessionId !== sessionId) return false;
      if (saved.revokedAt) return true;
      saved = {
        ...saved,
        version: saved.version + 1,
        revokedAt: NOW.toISOString(),
        revocationReason: reason,
      };
      return true;
    }),
    ...overrides,
  };
  return {
    store,
    protector: {
      seal: vi.fn(async () => ({
        version: 1 as const,
        keyId: "test-key",
        algorithm: "TEST-AEAD",
        ciphertext: "opaque-ciphertext",
      })),
      open: vi.fn(async () => PAYLOAD),
    },
    lookupKey: Buffer.alloc(32, 0x5a),
    now: () => NOW,
    idleTtlSeconds: 3600,
  };
}

function requestWithHandle(handle: string | null) {
  return {
    cookies: {
      get: (name: string) =>
        name === BFF_SESSION_COOKIE_NAME && handle
          ? { value: handle }
          : undefined,
    },
  };
}

describe("BFF session route composition boundary", () => {
  it("persists before issuing a cookie and never returns the raw handle", async () => {
    const order: string[] = [];
    const deps = makeDependencies({
      create: vi.fn(async (input) => {
        order.push("persist");
        return {
          sessionId: input.sessionId,
          handleDigest: input.handleDigest,
          credentialEnvelope: input.credentialEnvelope,
          createdAt: NOW.toISOString(),
          lastActivityAt: NOW.toISOString(),
          idleExpiresAt: new Date(NOW.getTime() + 3600_000).toISOString(),
          absoluteExpiresAt: input.absoluteExpiresAt,
          version: 1,
          revokedAt: null,
          revocationReason: null,
        };
      }),
    });
    const response = {
      cookies: {
        set: vi.fn(() => {
          order.push("cookie");
        }),
      },
    };

    const result = await createBffSessionForResponse(
      { credentialPayload: PAYLOAD },
      deps,
      response,
    );

    expect(order).toEqual(["persist", "cookie"]);
    expect(result).toHaveProperty("sessionId");
    expect(result).not.toHaveProperty("handle");
    expect(response.cookies.set).toHaveBeenCalledWith(
      BFF_SESSION_COOKIE_NAME,
      expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
      }),
    );
  });

  it("revokes a created session if cookie attachment fails", async () => {
    const deps = makeDependencies();
    const response = {
      cookies: {
        set: vi.fn(() => {
          throw new Error("response adapter internal secret");
        }),
      },
    };

    await expect(
      createBffSessionForResponse(
        { credentialPayload: PAYLOAD },
        deps,
        response,
      ),
    ).rejects.toMatchObject({
      name: "BffSessionCookieIssuanceError",
      message:
        "BFF session cookie issuance failed; the server-side session was invalidated where confirmation was available",
      sessionInvalidationConfirmed: true,
    });
    expect(deps.store.revoke).toHaveBeenCalledWith(
      expect.any(String),
      "security_response",
    );
  });

  it("resolves the opaque cookie through the authoritative session service", async () => {
    const deps = makeDependencies();
    const response = {
      cookies: {
        set: vi.fn((_name: string, _value: string, _options: unknown) => undefined),
      },
    };
    await createBffSessionForResponse(
      { credentialPayload: PAYLOAD },
      deps,
      response,
    );
    const handle = response.cookies.set.mock.calls[0][1];

    const record = await resolveBffSessionFromRequest(
      requestWithHandle(handle),
      deps,
    );
    expect(record).not.toBeNull();
    expect(record?.credentialEnvelope.ciphertext).toBe("opaque-ciphertext");
    expect(deps.store.findActiveByDigest).toHaveBeenCalledOnce();
  });

  it("durably revokes before clearing the browser cookie on logout", async () => {
    const order: string[] = [];
    const deps = makeDependencies({
      revoke: vi.fn(async () => {
        order.push("revoke");
        return true;
      }),
    });
    const response = { cookies: { set: vi.fn(() => order.push("clear")) } };
    const createdResponse = {
      cookies: {
        set: vi.fn((_name: string, _value: string, _options: unknown) => undefined),
      },
    };
    const created = await createBffSessionForResponse(
      { credentialPayload: PAYLOAD },
      deps,
      createdResponse,
    );
    const rawHandle = createdResponse.cookies.set.mock.calls[0][1] as string;
    expect(created.sessionId).toBeTruthy();

    await expect(
      revokeBffSessionFromRequest(
        requestWithHandle(rawHandle),
        response,
        deps,
      ),
    ).resolves.toBe(true);
    expect(order).toEqual(["revoke", "clear"]);
  });

  it("does not clear the cookie when the durable revoke operation fails", async () => {
    const deps = makeDependencies({
      revoke: vi.fn(async () => {
        throw new Error("database host=internal password=secret");
      }),
    });
    const createdResponse = {
      cookies: {
        set: vi.fn((_name: string, _value: string, _options: unknown) => undefined),
      },
    };
    await createBffSessionForResponse(
      { credentialPayload: PAYLOAD },
      deps,
      createdResponse,
    );
    const handle = createdResponse.cookies.set.mock.calls[0][1];
    const logoutResponse = { cookies: { set: vi.fn() } };

    await expect(
      revokeBffSessionFromRequest(
        requestWithHandle(handle),
        logoutResponse,
        deps,
      ),
    ).rejects.toMatchObject({
      name: "BffSessionStoreUnavailableError",
      message: "BFF session state is temporarily unavailable",
    });
    expect(logoutResponse.cookies.set).not.toHaveBeenCalled();
  });

  it("does not clear the cookie when durable revocation is unavailable", async () => {
    const deps = makeDependencies({
      findActiveByDigest: vi.fn(async () => {
        throw new Error("database connection password=secret");
      }),
    });
    const response = { cookies: { set: vi.fn() } };
    const handle = createBffSessionHandle();

    await expect(
      revokeBffSessionFromRequest(
        requestWithHandle(handle),
        response,
        deps,
      ),
    ).rejects.toBeInstanceOf(BffSessionStoreUnavailableError);
    expect(response.cookies.set).not.toHaveBeenCalled();
  });
});
