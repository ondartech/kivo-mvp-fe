import { describe, expect, it, vi } from "vitest";

import { createBffSessionHandle, digestBffSessionHandle, type BffSessionStore, type BffCredentialProtector } from "@/lib/server/bff/session-contract";
import { createBffRuntime } from "@/lib/server/bff/runtime";

function validDependencies() {
  const store: BffSessionStore & { admitDispatch: ReturnType<typeof vi.fn> } = {
    create: vi.fn(),
    findActiveByDigest: vi.fn(),
    replaceCredentials: vi.fn(),
    claimRefresh: vi.fn(),
    releaseRefresh: vi.fn(),
    touch: vi.fn(),
    revoke: vi.fn(),
    admitDispatch: vi.fn(),
  };
  const protector: BffCredentialProtector = {
    seal: vi.fn(),
    open: vi.fn(),
  };
  return { store, protector, lookupKey: Buffer.alloc(32, 0x5a) };
}

describe("BFF runtime composition", () => {
  it("rejects missing or undersized dependency material before exposing a runtime", () => {
    expect(() => createBffRuntime(undefined as never)).toThrow(
      "BFF runtime dependencies are incomplete",
    );
    expect(() =>
      createBffRuntime({
        ...validDependencies(),
        lookupKey: Buffer.alloc(31),
      }),
    ).toThrow("BFF runtime dependencies are incomplete");
  });

  it("creates an immutable facade over explicitly supplied adapters", () => {
    const dependencies = validDependencies();
    const runtime = createBffRuntime(dependencies);

    expect(Object.isFrozen(runtime)).toBe(true);
    expect(typeof runtime.createSession).toBe("function");
    expect(typeof runtime.resolveSession).toBe("function");
    expect(typeof runtime.touchSession).toBe("function");
    expect(typeof runtime.readCredentials).toBe("function");
    expect(typeof runtime.claimRefresh).toBe("function");
    expect(typeof runtime.releaseRefresh).toBe("function");
    expect(typeof runtime.replaceCredentials).toBe("function");
    expect(typeof runtime.revokeSession).toBe("function");
    expect(typeof runtime.dispatch).toBe("function");
  });

  it("does not silently substitute process-local or implicit adapters", () => {
    const dependencies = validDependencies();
    const runtime = createBffRuntime(dependencies);

    expect(runtime).toBeDefined();
    expect(dependencies.store.create).not.toHaveBeenCalled();
    expect(dependencies.store.admitDispatch).not.toHaveBeenCalled();
  });
  it("renews idle activity through the authoritative session store without changing credential generation", async () => {
    const dependencies = validDependencies();
    const handle = createBffSessionHandle();
    const sessionId = "9c4b26f0-1c0d-4c5a-9f36-4a4e9d2a3c11";
    const digest = digestBffSessionHandle(handle, dependencies.lookupKey);
    dependencies.store.findActiveByDigest = vi.fn(async () => ({
      sessionId,
      handleDigest: digest,
      credentialEnvelope: {
        version: 1 as const,
        keyId: "key-1",
        algorithm: "A256GCM",
        ciphertext: "c".repeat(64),
      },
      createdAt: "2026-12-20T10:00:00.000Z",
      lastActivityAt: "2026-12-20T10:00:00.000Z",
      idleExpiresAt: "2026-12-27T10:00:00.000Z",
      absoluteExpiresAt: "2026-12-27T10:00:00.000Z",
      version: 3,
      revokedAt: null,
      revocationReason: null,
    }));
    dependencies.store.touch = vi.fn(async () => true);
    const runtime = createBffRuntime(dependencies);
    const request = {
      cookies: {
        get: (name: string) =>
          name === "__Host-ondar_session" ? { value: handle } : undefined,
      },
    };

    await expect(runtime.touchSession(request)).resolves.toBe(true);
    expect(dependencies.store.touch).toHaveBeenCalledWith(sessionId, 3, 604_800);
  });

});
