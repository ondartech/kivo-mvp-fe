import { describe, expect, it, vi } from "vitest";

import {
  createBffSession,
  resolveBffSession,
  revokeBffSession,
  touchBffSession,
  type BffSessionDependencies,
} from "@/lib/server/bff/session-service";
import type {
  BffSessionRecord,
  BffSessionStore,
  CreateBffSession,
} from "@/lib/server/bff/session-contract";

const NOW = new Date("2026-12-19T10:00:00.000Z");
const KEY = Buffer.alloc(32, 0x41);
const ENVELOPE = {
  version: 1 as const,
  keyId: "bff-credential-key-v1",
  algorithm: "AES-256-GCM",
  ciphertext: "opaque-encrypted-payload",
};

function makeStore() {
  let saved: BffSessionRecord | null = null;
  const store: BffSessionStore = {
    create: vi.fn(async (input: CreateBffSession) => {
      saved = {
        ...input,
      };
    }),
    findActiveByDigest: vi.fn(async (digest: string) =>
      saved?.handleDigest === digest ? saved : null,
    ),
    replaceCredentials: vi.fn(async () => true),
    touch: vi.fn(async (sessionId: string, expectedVersion: number, lastActivityAt: string, idleExpiresAt: string) => {
      if (!saved || saved.sessionId !== sessionId || saved.version !== expectedVersion) return false;
      saved = { ...saved, version: saved.version + 1, lastActivityAt, idleExpiresAt };
      return true;
    }),
    revoke: vi.fn(async (sessionId: string, reason: string, at: string) => {
      if (!saved || saved.sessionId !== sessionId || saved.revokedAt) return false;
      saved = { ...saved, revokedAt: at, revocationReason: reason };
      return true;
    }),
  };
  return { store, getSaved: () => saved };
}

function dependencies(store: BffSessionStore): BffSessionDependencies {
  return { store, lookupKey: KEY, now: () => NOW };
}

describe("BFF session lifecycle service", () => {
  it("creates a session with only a digest of the browser handle", async () => {
    const { store, getSaved } = makeStore();
    const created = await createBffSession(
      { credentialEnvelope: ENVELOPE },
      dependencies(store),
    );

    expect(created.handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(getSaved()?.handleDigest).not.toBe(created.handle);
    expect(getSaved()?.absoluteExpiresAt).toBe("2026-12-26T10:00:00.000Z");
    expect(getSaved()?.idleExpiresAt).toBe("2026-12-26T10:00:00.000Z");
  });

  it("caps BFF expiry at an earlier Core expiry and the configured idle lifetime", async () => {
    const { store, getSaved } = makeStore();
    const created = await createBffSession(
      {
        credentialEnvelope: ENVELOPE,
        coreAbsoluteExpiresAt: "2026-12-22T10:00:00.000Z",
      },
      { ...dependencies(store), idleTtlSeconds: 3600 },
    );

    expect(created.absoluteExpiresAt).toBe("2026-12-22T10:00:00.000Z");
    expect(getSaved()?.idleExpiresAt).toBe("2026-12-19T11:00:00.000Z");
  });

  it("rejects expired or overlong Core expiry and invalid envelopes", async () => {
    const { store } = makeStore();
    await expect(
      createBffSession(
        { credentialEnvelope: ENVELOPE, coreAbsoluteExpiresAt: "2026-12-19T09:59:59Z" },
        dependencies(store),
      ),
    ).rejects.toThrow("Core session expiry");
    await expect(
      createBffSession(
        { credentialEnvelope: ENVELOPE, coreAbsoluteExpiresAt: "2027-01-01T00:00:00Z" },
        dependencies(store),
      ),
    ).rejects.toThrow("Core session expiry");
    await expect(
      createBffSession({ credentialEnvelope: { ...ENVELOPE, ciphertext: "" } }, dependencies(store)),
    ).rejects.toThrow("encrypted BFF credential envelope");
    expect(store.create).not.toHaveBeenCalled();
  });

  it("resolves only an active session through the keyed digest", async () => {
    const { store } = makeStore();
    const created = await createBffSession(
      { credentialEnvelope: ENVELOPE },
      dependencies(store),
    );

    await expect(resolveBffSession(created.handle, dependencies(store))).resolves.toMatchObject({
      sessionId: created.sessionId,
    });
    await expect(resolveBffSession("malformed", dependencies(store))).resolves.toBeNull();
    await expect(resolveBffSession(null, dependencies(store))).resolves.toBeNull();
  });

  it("rejects store records that do not match the requested handle digest", async () => {
    const { store } = makeStore();
    const created = await createBffSession(
      { credentialEnvelope: ENVELOPE },
      dependencies(store),
    );
    const mismatchedStore = {
      ...store,
      findActiveByDigest: vi.fn(async () => ({
        sessionId: created.sessionId,
        handleDigest: "0".repeat(64),
        credentialEnvelope: ENVELOPE,
        createdAt: NOW.toISOString(),
        lastActivityAt: NOW.toISOString(),
        idleExpiresAt: "2026-12-26T10:00:00.000Z",
        absoluteExpiresAt: "2026-12-26T10:00:00.000Z",
        version: 1,
        revokedAt: null,
        revocationReason: null,
      })),
    } satisfies BffSessionStore;

    await expect(
      resolveBffSession(created.handle, dependencies(mismatchedStore)),
    ).resolves.toBeNull();
  });

  it("rejects records that have expired or are already revoked", async () => {
    const { store, getSaved } = makeStore();
    const created = await createBffSession(
      { credentialEnvelope: ENVELOPE },
      dependencies(store),
    );
    const saved = getSaved()!;
    const expiredStore = {
      ...store,
      findActiveByDigest: vi.fn(async () => ({
        ...saved,
        idleExpiresAt: "2026-12-19T09:00:00.000Z",
      })),
    } satisfies BffSessionStore;
    await expect(resolveBffSession(created.handle, dependencies(expiredStore))).resolves.toBeNull();

    const revokedStore = {
      ...store,
      findActiveByDigest: vi.fn(async () => ({
        ...saved,
        revokedAt: "2026-12-19T09:00:00.000Z",
      })),
    } satisfies BffSessionStore;
    await expect(resolveBffSession(created.handle, dependencies(revokedStore))).resolves.toBeNull();
  });

  it("renews idle expiry with a versioned store operation and caps it at absolute expiry", async () => {
    const { store, getSaved } = makeStore();
    const created = await createBffSession(
      {
        credentialEnvelope: ENVELOPE,
        coreAbsoluteExpiresAt: "2026-12-19T10:30:00.000Z",
      },
      { ...dependencies(store), idleTtlSeconds: 3600 },
    );

    await expect(touchBffSession(created.handle, dependencies(store))).resolves.toBe(true);
    expect(store.touch).toHaveBeenCalledWith(
      created.sessionId,
      1,
      NOW.toISOString(),
      "2026-12-19T10:30:00.000Z",
    );
    expect(getSaved()?.version).toBe(2);
  });

  it("revokes the resolved session durably and does not revoke unknown handles", async () => {
    const { store, getSaved } = makeStore();
    const created = await createBffSession(
      { credentialEnvelope: ENVELOPE },
      dependencies(store),
    );

    await expect(
      revokeBffSession(created.handle, "logout", dependencies(store)),
    ).resolves.toBe(true);
    expect(getSaved()?.revocationReason).toBe("logout");
    await expect(
      revokeBffSession("malformed", "logout", dependencies(store)),
    ).resolves.toBe(false);
  });

  it("surfaces invalid lookup-key configuration instead of disguising it as an unknown session", async () => {
    const { store } = makeStore();
    await expect(
      resolveBffSession(
        Buffer.alloc(32, 0x42).toString("base64url"),
        { store, lookupKey: Buffer.alloc(31, 0x42), now: () => NOW },
      ),
    ).rejects.toThrow("lookup key is unavailable or invalid");
    expect(store.findActiveByDigest).not.toHaveBeenCalled();
  });

  it("fails closed when durable store operations fail", async () => {
    const store = {
      create: vi.fn(async () => {
        throw new Error("store unavailable");
      }),
      findActiveByDigest: vi.fn(async () => {
        throw new Error("store unavailable");
      }),
      replaceCredentials: vi.fn(async () => false),
      touch: vi.fn(async () => false),
      revoke: vi.fn(async () => false),
    } satisfies BffSessionStore;

    await expect(
      createBffSession({ credentialEnvelope: ENVELOPE }, dependencies(store)),
    ).rejects.toThrow("store unavailable");
    await expect(
      resolveBffSession(Buffer.alloc(32, 0x42).toString("base64url"), dependencies(store)),
    ).rejects.toThrow(
      "store unavailable",
    );
  });
});
