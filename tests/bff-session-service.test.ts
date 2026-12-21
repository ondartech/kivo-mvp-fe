import { describe, expect, it, vi } from "vitest";

import {
  BFF_CREDENTIAL_PROTECTION_PURPOSE,
  type BffCredentialEnvelope,
  type BffCredentialProtector,
  type BffCredentialProtectionContext,
  type BffSessionRecord,
  type BffSessionStore,
  type CreateBffSession,
  type ReplaceBffCredentials,
} from "@/lib/server/bff/session-contract";
import {
  BffCredentialReadError,
  BffCredentialProtectionUnavailableError,
  BffSessionCreationOutcomeAmbiguousError,
  BffSessionStoreUnavailableError,
  claimBffSessionRefresh,
  createBffSession,
  readBffCredentialPayload,
  releaseBffSessionRefresh,
  replaceBffCredentialPayload,
  resolveBffSession,
  revokeBffSession,
  touchBffSession,
  type BffSessionDependencies,
} from "@/lib/server/bff/session-service";

const NOW = new Date("2026-12-19T10:00:00.000Z");
const KEY = Buffer.alloc(32, 0x41);
const PAYLOAD = Buffer.from('{"access_token":"secret","refresh_token":"secret"}');
const ENVELOPE: BffCredentialEnvelope = {
  version: 1,
  keyId: "bff-credential-key-v1",
  algorithm: "AES-256-GCM",
  ciphertext: "opaque-encrypted-payload",
};

function makeProtector() {
  const contexts: BffCredentialProtectionContext[] = [];
  const protector: BffCredentialProtector = {
    seal: vi.fn(async (_plaintext: Uint8Array, context: BffCredentialProtectionContext) => {
      contexts.push(context);
      return ENVELOPE;
    }),
    open: vi.fn(async (_envelope: BffCredentialEnvelope, context: BffCredentialProtectionContext) => {
      contexts.push(context);
      return Buffer.from(PAYLOAD);
    }),
  };
  return { protector, contexts };
}

function makeStore() {
  let saved: BffSessionRecord | null = null;
  let activeClaim: {
    sessionId: string;
    expectedVersion: number;
    attemptId: string;
    leaseExpiresAt: string;
  } | null = null;
  const store: BffSessionStore = {
    create: vi.fn(async (input: CreateBffSession) => {
      const createdAt = NOW.toISOString();
      const created: BffSessionRecord = {
        ...input,
        createdAt,
        lastActivityAt: createdAt,
        idleExpiresAt: new Date(
          Math.min(
            NOW.getTime() + input.idleTtlSeconds * 1000,
            Date.parse(input.absoluteExpiresAt),
          ),
        ).toISOString(),
        version: 1,
        revokedAt: null,
        revocationReason: null,
      };
      saved = created;
      return created;
    }),
    findActiveByDigest: vi.fn(async (digest: string) =>
      saved?.handleDigest === digest &&
      saved.revokedAt === null &&
      Date.parse(saved.idleExpiresAt) > NOW.getTime() &&
      Date.parse(saved.absoluteExpiresAt) > NOW.getTime()
        ? saved
        : null,
    ),
    claimRefresh: vi.fn(async (sessionId: string, expectedVersion: number, attemptId: string) => {
      if (!saved || saved.sessionId !== sessionId || saved.version !== expectedVersion || saved.revokedAt) {
        return { status: "STALE" as const, leaseExpiresAt: null };
      }
      if (activeClaim) {
        if (Date.parse(activeClaim.leaseExpiresAt) <= NOW.getTime()) {
          saved = {
            ...saved,
            revokedAt: NOW.toISOString(),
            revocationReason: "refresh_outcome_ambiguous",
          };
          activeClaim = null;
          return { status: "OUTCOME_UNKNOWN" as const, leaseExpiresAt: null };
        }
        if (activeClaim.attemptId === attemptId && activeClaim.expectedVersion === expectedVersion) {
          return { status: "ACQUIRED" as const, leaseExpiresAt: activeClaim.leaseExpiresAt };
        }
        return { status: "IN_PROGRESS" as const, leaseExpiresAt: activeClaim.leaseExpiresAt };
      }
      activeClaim = {
        sessionId,
        expectedVersion,
        attemptId,
        leaseExpiresAt: new Date(NOW.getTime() + 30_000).toISOString(),
      };
      return { status: "ACQUIRED" as const, leaseExpiresAt: activeClaim.leaseExpiresAt };
    }),
    releaseRefresh: vi.fn(async (sessionId: string, expectedVersion: number, attemptId: string) => {
      if (
        !activeClaim ||
        activeClaim.sessionId !== sessionId ||
        activeClaim.expectedVersion !== expectedVersion ||
        activeClaim.attemptId !== attemptId
      ) {
        return false;
      }
      activeClaim = null;
      return true;
    }),
    replaceCredentials: vi.fn(async (input: ReplaceBffCredentials) => {
      if (
        !saved ||
        saved.sessionId !== input.sessionId ||
        saved.version !== input.expectedVersion ||
        saved.revokedAt ||
        !activeClaim ||
        activeClaim.sessionId !== input.sessionId ||
        activeClaim.expectedVersion !== input.expectedVersion ||
        activeClaim.attemptId !== input.refreshAttemptId
      ) {
        return false;
      }
      activeClaim = null;
      saved = {
        ...saved,
        credentialEnvelope: input.credentialEnvelope,
        version: saved.version + 1,
        lastActivityAt: NOW.toISOString(),
        idleExpiresAt: new Date(
          Math.min(
            NOW.getTime() + input.idleTtlSeconds * 1000,
            Date.parse(saved.absoluteExpiresAt),
          ),
        ).toISOString(),
      };
      return true;
    }),
    touch: vi.fn(async (sessionId: string, expectedVersion: number) => {
      if (!saved || saved.sessionId !== sessionId || saved.version !== expectedVersion || saved.revokedAt) {
        return false;
      }
      saved = {
        ...saved,
        lastActivityAt: NOW.toISOString(),
        idleExpiresAt: new Date(
          Math.min(
            NOW.getTime() + 604800 * 1000,
            Date.parse(saved.absoluteExpiresAt),
          ),
        ).toISOString(),
      };
      return true;
    }),
    revoke: vi.fn(async (sessionId: string, reason: string) => {
      if (!saved || saved.sessionId !== sessionId) return false;
      if (saved.revokedAt) return true;
      activeClaim = null;
      saved = {
        ...saved,
        version: saved.version + 1,
        revokedAt: NOW.toISOString(),
        revocationReason: reason,
      };
      return true;
    }),
  };
  return { store, getSaved: () => saved };
}

async function acquireRefresh(
  handle: string,
  deps: BffSessionDependencies,
  expectedVersion = 1,
): Promise<string> {
  const attemptId = "11111111-1111-4111-8111-111111111111";
  const claim = await claimBffSessionRefresh(handle, expectedVersion, attemptId, deps);
  if (!claim || claim.status !== "ACQUIRED") {
    throw new Error("Test setup could not acquire the refresh lease");
  }
  return attemptId;
}

async function replaceAfterClaim(
  handle: string,
  payload: Uint8Array,
  deps: BffSessionDependencies,
  expectedVersion = 1,
): Promise<boolean> {
  const attemptId = await acquireRefresh(handle, deps, expectedVersion);
  return replaceBffCredentialPayload(handle, attemptId, payload, deps);
}

function dependencies(
  store: BffSessionStore,
  protector: BffCredentialProtector,
): BffSessionDependencies {
  return { store, protector, lookupKey: KEY, now: () => NOW };
}

describe("BFF session lifecycle service", () => {
  it("seals credentials with session-bound context before durable insertion", async () => {
    const { store, getSaved } = makeStore();
    const { protector, contexts } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession(
      { credentialPayload: PAYLOAD },
      deps,
    );

    expect(protector.seal).toHaveBeenCalledWith(
      PAYLOAD,
      {
        sessionId: created.sessionId,
        purpose: BFF_CREDENTIAL_PROTECTION_PURPOSE,
      },
    );
    expect(contexts[0].sessionId).toBe(created.sessionId);
    expect(getSaved()?.credentialEnvelope).toEqual(ENVELOPE);
    expect(getSaved()?.handleDigest).not.toBe(created.handle);
    expect(created.absoluteExpiresAt).toBe("2026-12-26T10:00:00.000Z");
  });

  it("accepts a structurally identical envelope returned as a deserialized store value", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deserializingStore = {
      ...store,
      create: vi.fn(async (input: CreateBffSession) => {
        const record = await store.create(input);
        return {
          ...record,
          credentialEnvelope: JSON.parse(JSON.stringify(record.credentialEnvelope)) as BffCredentialEnvelope,
        };
      }),
    } satisfies BffSessionStore;

    await expect(
      createBffSession(
        { credentialPayload: PAYLOAD },
        dependencies(deserializingStore, protector),
      ),
    ).resolves.toMatchObject({
      sessionId: expect.any(String),
      handle: expect.any(String),
    });
  });

  it("caps BFF expiry at an earlier Core expiry and delegates idle timestamps to the store", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const created = await createBffSession(
      {
        credentialPayload: PAYLOAD,
        coreAbsoluteExpiresAt: "2026-12-22T10:00:00.000Z",
      },
      { ...dependencies(store, protector), idleTtlSeconds: 3600 },
    );

    expect(created.absoluteExpiresAt).toBe("2026-12-22T10:00:00.000Z");
    expect(store.create).toHaveBeenCalledWith(
      expect.objectContaining({
        absoluteExpiresAt: "2026-12-22T10:00:00.000Z",
        idleTtlSeconds: 3600,
      }),
    );
  });

  it("rejects invalid payloads, expiry bounds and malformed protector output before insertion", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);

    await expect(
      createBffSession({ credentialPayload: new Uint8Array() }, deps),
    ).rejects.toThrow("non-empty bytes");
    await expect(
      createBffSession(
        { credentialPayload: PAYLOAD, coreAbsoluteExpiresAt: "2026-12-19T09:59:59Z" },
        deps,
      ),
    ).rejects.toThrow("Core session expiry");
    await expect(
      createBffSession(
        { credentialPayload: PAYLOAD, coreAbsoluteExpiresAt: "2027-01-01T00:00:00Z" },
        deps,
      ),
    ).rejects.toThrow("Core session expiry");

    const badProtector: BffCredentialProtector = {
      ...protector,
      seal: vi.fn(async () => ({ ...ENVELOPE, ciphertext: "" })),
    };
    await expect(
      createBffSession(
        { credentialPayload: PAYLOAD },
        { ...deps, protector: badProtector },
      ),
    ).rejects.toThrow("invalid envelope");
    expect(store.create).not.toHaveBeenCalled();
  });

  it("does not create a session if credential sealing fails", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const failingProtector: BffCredentialProtector = {
      ...protector,
      seal: vi.fn(async () => {
        throw new Error("key provider unavailable");
      }),
    };

    await expect(
      createBffSession(
        { credentialPayload: PAYLOAD },
        dependencies(store, failingProtector),
      ),
    ).rejects.toMatchObject({
      name: "BffCredentialProtectionUnavailableError",
      message: "BFF credential protection is temporarily unavailable",
    });
    expect(store.create).not.toHaveBeenCalled();
  });

  it("does not return a browser handle when durable creation has an ambiguous outcome", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const failingStore = {
      ...store,
      create: vi.fn(async (_input: CreateBffSession) => {
        throw new Error("commit outcome unknown");
      }),
    } satisfies BffSessionStore;

    await expect(
      createBffSession(
        { credentialPayload: PAYLOAD },
        dependencies(failingStore, protector),
      ),
    ).rejects.toMatchObject({
      name: "BffSessionCreationOutcomeAmbiguousError",
      sessionInvalidationConfirmed: false,
    });
    expect(failingStore.revoke).toHaveBeenCalledWith(
      expect.any(String),
      "security_response",
    );
  });

  it("revokes a session when create commits but its acknowledgement is lost", async () => {
    const { store, getSaved } = makeStore();
    const { protector } = makeProtector();
    const ambiguousStore = {
      ...store,
      create: vi.fn(async (input: CreateBffSession) => {
        await store.create(input);
        throw new Error("commit acknowledgement lost");
      }),
    } satisfies BffSessionStore;

    await expect(
      createBffSession(
        { credentialPayload: PAYLOAD },
        dependencies(ambiguousStore, protector),
      ),
    ).rejects.toMatchObject({
      name: "BffSessionCreationOutcomeAmbiguousError",
      sessionInvalidationConfirmed: true,
    });
    expect(store.revoke).toHaveBeenCalledWith(
      expect.any(String),
      "security_response",
    );
    expect(getSaved()?.revokedAt).toBe(NOW.toISOString());
  });

  it("revokes a persisted session when the store returns an inconsistent create record", async () => {
    const { store, getSaved } = makeStore();
    const { protector } = makeProtector();
    const malformedStore = {
      ...store,
      create: vi.fn(async (input: CreateBffSession) => {
        const record = await store.create(input);
        return { ...record, sessionId: "unexpected-session-id" };
      }),
    } satisfies BffSessionStore;

    await expect(
      createBffSession(
        { credentialPayload: PAYLOAD },
        dependencies(malformedStore, protector),
      ),
    ).rejects.toMatchObject({
      name: "BffSessionCreationOutcomeAmbiguousError",
      sessionInvalidationConfirmed: true,
    });
    expect(store.revoke).toHaveBeenCalledWith(
      expect.any(String),
      "security_response",
    );
    expect(getSaved()?.revokedAt).toBe(NOW.toISOString());
  });

  it("resolves only an active session through the keyed digest", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);

    await expect(resolveBffSession(created.handle, deps)).resolves.toMatchObject({
      sessionId: created.sessionId,
    });
    await expect(resolveBffSession("malformed", deps)).resolves.toBeNull();
    await expect(resolveBffSession(null, deps)).resolves.toBeNull();
  });

  it("rejects mismatched or malformed store records", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);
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
      resolveBffSession(created.handle, dependencies(mismatchedStore, protector)),
    ).resolves.toBeNull();
  });

  it("opens credentials only with the same session-bound protection context", async () => {
    const { store } = makeStore();
    const { protector, contexts } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);

    await expect(readBffCredentialPayload(created.handle, deps)).resolves.toEqual(PAYLOAD);
    expect(protector.open).toHaveBeenCalledWith(
      ENVELOPE,
      {
        sessionId: created.sessionId,
        purpose: BFF_CREDENTIAL_PROTECTION_PURPOSE,
      },
    );
    expect(contexts.every((context) => context.sessionId === created.sessionId)).toBe(true);
  });

  it("propagates authentication/decryption failure without returning credentials", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);
    const failingProtector: BffCredentialProtector = {
      ...protector,
      open: vi.fn(async () => {
        throw new Error("authentication tag mismatch");
      }),
    };

    let captured: unknown;
    try {
      await readBffCredentialPayload(created.handle, { ...deps, protector: failingProtector });
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeInstanceOf(BffCredentialReadError);
    expect(captured).toMatchObject({ name: "BffCredentialReadError" });
    expect((captured as Error).message).toBe("BFF credentials are temporarily unavailable");
    expect((captured as Error).message).not.toContain("authentication tag mismatch");
    expect(Object.getOwnPropertyNames(captured as object)).not.toContain("cause");
  });

  it("replaces credentials with an atomic expected-version update", async () => {
    const { store, getSaved } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);

    await expect(
      replaceAfterClaim(created.handle, Buffer.from('{"access_token":"next"}'), deps),
    ).resolves.toBe(true);
    expect(store.replaceCredentials).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: created.sessionId,
        expectedVersion: 1,
        idleTtlSeconds: 604800,
      }),
    );
    expect(getSaved()?.version).toBe(2);
  });

  it("does not replace credentials when the store rejects a stale version", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);
    const staleStore = {
      ...store,
      replaceCredentials: vi.fn(async () => false),
    } satisfies BffSessionStore;

    await expect(
      replaceAfterClaim(created.handle, PAYLOAD, dependencies(staleStore, protector)),
    ).resolves.toBe(false);
  });

  it("does not let ordinary activity renewal invalidate credential replacement", async () => {
    const { store, getSaved } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);

    await expect(touchBffSession(created.handle, deps)).resolves.toBe(true);
    expect(getSaved()?.version).toBe(1);

    await expect(
      replaceAfterClaim(
        created.handle,
        Buffer.from('{"access_token":"rotated","refresh_token":"rotated"}'),
        deps,
      ),
    ).resolves.toBe(true);
    expect(getSaved()?.version).toBe(2);
  });

  it("renews idle expiry through a versioned database-time store operation", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);

    await expect(touchBffSession(created.handle, deps)).resolves.toBe(true);
    expect(store.touch).toHaveBeenCalledWith(created.sessionId, 1, 604800);
  });

  it("confirms an already-revoked session idempotently", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);

    await expect(revokeBffSession(created.handle, "logout", deps)).resolves.toBe(true);
    await expect(
      store.revoke(created.sessionId, "security_response"),
    ).resolves.toBe(true);
  });

  it("revokes without a stale version precondition so revocation wins state races", async () => {
    const { store, getSaved } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);

    await expect(revokeBffSession(created.handle, "logout", deps)).resolves.toBe(true);
    expect(store.revoke).toHaveBeenCalledWith(created.sessionId, "logout");
    expect(getSaved()?.revocationReason).toBe("logout");
    await expect(resolveBffSession(created.handle, deps)).resolves.toBeNull();
  });

  it("serializes competing refresh attempts and releases only the matching lease", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);
    const firstAttempt = await acquireRefresh(created.handle, deps);
    const competing = await claimBffSessionRefresh(
      created.handle,
      1,
      "22222222-2222-4222-8222-222222222222",
      deps,
    );

    expect(competing?.status).toBe("IN_PROGRESS");
    await expect(
      releaseBffSessionRefresh(created.handle, 1, "33333333-3333-4333-8333-333333333333", deps),
    ).resolves.toBe(false);
    await expect(
      releaseBffSessionRefresh(created.handle, 1, firstAttempt, deps),
    ).resolves.toBe(true);

    const secondAttempt = await acquireRefresh(
      created.handle,
      deps,
      1,
    );
    expect(secondAttempt).toBe(firstAttempt);
    expect(store.releaseRefresh).toHaveBeenCalledWith(
      created.sessionId,
      1,
      firstAttempt,
    );
  });

  it("serializes concurrent credential CAS attempts so only one writer wins", async () => {
    const { store, getSaved } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);
    const attemptId = await acquireRefresh(created.handle, deps);

    const outcomes = await Promise.all([
      replaceBffCredentialPayload(created.handle, attemptId, Buffer.from('{"generation":2}'), deps),
      replaceBffCredentialPayload(created.handle, attemptId, Buffer.from('{"generation":3}'), deps),
    ]);

    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(outcomes.filter((value) => !value)).toHaveLength(1);
    expect(getSaved()?.version).toBe(3);
    expect(getSaved()?.revokedAt).toBe(NOW.toISOString());
    expect(getSaved()?.revocationReason).toBe("credential_store_outcome_ambiguous");
  });

  it("revokes the session when protecting newly rotated credentials fails", async () => {
    const { store, getSaved } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);
    const failingProtector: BffCredentialProtector = {
      ...protector,
      seal: vi.fn(async () => {
        throw new Error("credential key provider unavailable");
      }),
    };

    await expect(
      replaceAfterClaim(
        created.handle,
        Buffer.from('{"refresh_token":"already-rotated"}'),
        { ...deps, protector: failingProtector },
      ),
    ).rejects.toMatchObject({
      name: "BffCredentialReplacementOutcomeAmbiguousError",
      failureStage: "credential_protection",
      sessionInvalidationConfirmed: true,
    });

    expect(store.revoke).toHaveBeenCalledWith(
      created.sessionId,
      "credential_store_outcome_ambiguous",
    );
    expect(getSaved()?.revokedAt).toBe(NOW.toISOString());
  });

  it("revokes the session when credential replacement has an ambiguous store outcome", async () => {
    const { store, getSaved } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);
    const ambiguousStore = {
      ...store,
      replaceCredentials: vi.fn(async () => {
        throw new Error("commit acknowledgement lost");
      }),
    } satisfies BffSessionStore;

    await expect(
      replaceAfterClaim(
        created.handle,
        Buffer.from('{"refresh_token":"rotated"}'),
        dependencies(ambiguousStore, protector),
      ),
    ).rejects.toMatchObject({
      name: "BffCredentialReplacementOutcomeAmbiguousError",
      failureStage: "store_commit",
      sessionInvalidationConfirmed: true,
    });

    expect(ambiguousStore.revoke).toHaveBeenCalledWith(
      created.sessionId,
      "credential_store_outcome_ambiguous",
    );
    expect(getSaved()?.revokedAt).toBe(NOW.toISOString());
    await expect(resolveBffSession(created.handle, deps)).resolves.toBeNull();
  });

  it("does not expose storage-provider exception details on ambiguous replacement errors", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);
    const failingStore = {
      ...store,
      replaceCredentials: vi.fn(async () => {
        throw new Error("postgres password=secret internal connection string");
      }),
      revoke: vi.fn(async () => {
        throw new Error("vault-key=secret provider diagnostic");
      }),
    } satisfies BffSessionStore;

    let captured: unknown;
    try {
      await replaceAfterClaim(
        created.handle,
        Buffer.from('{"refresh_token":"rotated"}'),
        dependencies(failingStore, protector),
      );
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeInstanceOf(Error);
    expect(captured).toMatchObject({
      name: "BffCredentialReplacementOutcomeAmbiguousError",
      failureStage: "store_commit",
      sessionInvalidationConfirmed: false,
    });
    expect(JSON.stringify(captured)).not.toContain("password=secret");
    expect(JSON.stringify(captured)).not.toContain("vault-key=secret");
    expect((captured as Error).message).not.toContain("postgres");
  });

  it("surfaces an ambiguous replacement when durable session invalidation cannot be confirmed", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);
    const failingStore = {
      ...store,
      replaceCredentials: vi.fn(async () => {
        throw new Error("commit outcome unknown");
      }),
      revoke: vi.fn(async () => {
        throw new Error("revocation store unavailable");
      }),
    } satisfies BffSessionStore;

    await expect(
      replaceAfterClaim(
        created.handle,
        Buffer.from('{"refresh_token":"rotated"}'),
        dependencies(failingStore, protector),
      ),
    ).rejects.toMatchObject({
      name: "BffCredentialReplacementOutcomeAmbiguousError",
      failureStage: "store_commit",
      sessionInvalidationConfirmed: false,
    });
  });

  it("invalidates the session after a stale credential CAS instead of retaining an uncertain token generation", async () => {
    const { store, getSaved } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);
    const staleStore = {
      ...store,
      replaceCredentials: vi.fn(async () => false),
    } satisfies BffSessionStore;

    await expect(
      replaceAfterClaim(
        created.handle,
        Buffer.from('{"refresh_token":"rotated"}'),
        dependencies(staleStore, protector),
      ),
    ).resolves.toBe(false);

    expect(staleStore.revoke).toHaveBeenCalledWith(
      created.sessionId,
      "credential_store_outcome_ambiguous",
    );
    expect(getSaved()?.revokedAt).toBe(NOW.toISOString());
  });

  it("makes revocation win whether it races before or after an idle touch", async () => {
    const first = makeStore();
    const firstProtector = makeProtector();
    const firstDeps = dependencies(first.store, firstProtector.protector);
    const firstSession = await createBffSession({ credentialPayload: PAYLOAD }, firstDeps);

    const touchThenRevoke = await Promise.all([
      first.store.touch(firstSession.sessionId, 1, 604800),
      first.store.revoke(firstSession.sessionId, "security_response"),
    ]);
    expect(touchThenRevoke).toEqual([true, true]);
    expect(first.getSaved()?.revokedAt).toBe(NOW.toISOString());
    await expect(touchBffSession(firstSession.handle, firstDeps)).resolves.toBe(false);

    const second = makeStore();
    const secondProtector = makeProtector();
    const secondDeps = dependencies(second.store, secondProtector.protector);
    const secondSession = await createBffSession({ credentialPayload: PAYLOAD }, secondDeps);

    expect(await second.store.revoke(secondSession.sessionId, "logout")).toBe(true);
    expect(await second.store.touch(secondSession.sessionId, 1, 604800)).toBe(false);
    expect(second.getSaved()?.revokedAt).toBe(NOW.toISOString());
  });

  it("fails closed on invalid lookup-key configuration and durable store failures", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const handle = Buffer.alloc(32, 0x42).toString("base64url");

    await expect(
      resolveBffSession(handle, {
        ...deps,
        lookupKey: Buffer.alloc(31, 0x42),
      }),
    ).rejects.toThrow("lookup key is unavailable or invalid");

    const failingStore = {
      ...store,
      findActiveByDigest: vi.fn(async () => {
        throw new Error("store unavailable");
      }),
    } satisfies BffSessionStore;
    await expect(
      resolveBffSession(handle, dependencies(failingStore, protector)),
    ).rejects.toMatchObject({
      name: "BffSessionStoreUnavailableError",
      message: "BFF session state is temporarily unavailable",
    });
  });

  it("sanitizes an ambiguous durable-create failure and never returns a browser handle", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const failingStore = {
      ...store,
      create: vi.fn(async (_input: CreateBffSession) => {
        throw new Error("postgres password=secret commit acknowledgement lost");
      }),
    } satisfies BffSessionStore;

    let captured: unknown;
    try {
      await createBffSession(
        { credentialPayload: PAYLOAD },
        dependencies(failingStore, protector),
      );
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeInstanceOf(BffSessionCreationOutcomeAmbiguousError);
    expect((captured as Error).message).toBe(
      "BFF session creation outcome is ambiguous; no browser session cookie may be issued",
    );
    expect(Object.getOwnPropertyNames(captured as object)).not.toContain("cause");
    expect(JSON.stringify(captured)).not.toContain("password=secret");
  });

  it("sanitizes durable touch and revoke failures", async () => {
    const { store } = makeStore();
    const { protector } = makeProtector();
    const deps = dependencies(store, protector);
    const created = await createBffSession({ credentialPayload: PAYLOAD }, deps);

    const failingTouchStore = {
      ...store,
      touch: vi.fn(async () => {
        throw new Error("database host=db.internal password=secret");
      }),
    } satisfies BffSessionStore;
    await expect(
      touchBffSession(
        created.handle,
        dependencies(failingTouchStore, protector),
      ),
    ).rejects.toMatchObject({
      name: "BffSessionStoreUnavailableError",
      message: "BFF session state is temporarily unavailable",
    });

    const failingRevokeStore = {
      ...store,
      revoke: vi.fn(async () => {
        throw new Error("database host=db.internal password=secret");
      }),
    } satisfies BffSessionStore;
    await expect(
      revokeBffSession(
        created.handle,
        "logout",
        dependencies(failingRevokeStore, protector),
      ),
    ).rejects.toMatchObject({
      name: "BffSessionStoreUnavailableError",
      message: "BFF session state is temporarily unavailable",
    });
  });
});
