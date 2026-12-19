import { describe, expect, it, vi } from "vitest";

import { digestBffSessionHandle, type BffSessionRecord, type BffSessionStore } from "@/lib/server/bff/session-contract";
import {
  BffCredentialReadError,
  BffSessionStoreUnavailableError,
} from "@/lib/server/bff/session-service";
import {
  dispatchWithBffSession,
  type BffDispatchAdmissionStore,
} from "@/lib/server/bff/dispatch-admission";

const handle = Buffer.alloc(32, 0x42).toString("base64url");
const lookupKey = Buffer.alloc(32, 0x5a);

const record: BffSessionRecord = {
  sessionId: "session-1",
  handleDigest: digestBffSessionHandle(handle, lookupKey),
  credentialEnvelope: {
    version: 1,
    keyId: "test-key",
    algorithm: "TEST-AEAD",
    ciphertext: "opaque-ciphertext",
  },
  createdAt: "2026-12-19T10:00:00.000Z",
  lastActivityAt: "2026-12-19T10:00:00.000Z",
  idleExpiresAt: "2026-12-20T10:00:00.000Z",
  absoluteExpiresAt: "2026-12-26T10:00:00.000Z",
  version: 7,
  revokedAt: null,
  revocationReason: null,
};
function dependencies(admissionStore: BffDispatchAdmissionStore) {
  const order: string[] = [];
  const store: BffSessionStore = {
    create: vi.fn(),
    findActiveByDigest: vi.fn(async () => record),
    replaceCredentials: vi.fn(),
    touch: vi.fn(),
    revoke: vi.fn(),
  };
  const protector = {
    seal: vi.fn(),
    open: vi.fn(async () => {
      order.push("decrypt");
      return new TextEncoder().encode('{"refresh_token":"opaque"}');
    }),
  };
  return {
    order,
    value: {
      store,
      protector,
      lookupKey,
      admissionStore,
    },
  };
}

describe("BFF final dispatch admission", () => {
  it("decrypts, admits and invokes the dispatcher without an intervening asynchronous step", async () => {
    const state = dependencies({
      admitDispatch: vi.fn(async (input) => {
        state.order.push("admit");
        expect(input.sessionId).toBe(record.sessionId);
        expect(input.expectedCredentialVersion).toBe(7);
        expect(input.dispatchId).toBeTruthy();
        return true;
      }),
    });

    const result = await dispatchWithBffSession(handle, state.value, async ({ credentialPayload, admission }) => {
      state.order.push("dispatch");
      expect(credentialPayload).toBeInstanceOf(Uint8Array);
      expect(admission.credentialVersion).toBe(7);
      return "sent";
    });
    expect(state.order).toEqual(["decrypt", "admit", "dispatch"]);
    expect(result).toMatchObject({
      admission: {
        sessionId: record.sessionId,
        credentialVersion: 7,
        dispatchId: expect.any(String),
      },
      result: "sent",
    });
  });

  it("withholds credentials when revocation wins before admission", async () => {
    const state = dependencies({
      admitDispatch: vi.fn(async () => false),
    });

    await expect(dispatchWithBffSession(handle, state.value, vi.fn())).resolves.toBeNull();
    expect(state.value.admissionStore.admitDispatch).toHaveBeenCalledOnce();
  });

  it("fails closed when the durable admission store is unavailable", async () => {
    const state = dependencies({
      admitDispatch: vi.fn(async () => {
        throw new Error("database password=secret");
      }),
    });

    await expect(dispatchWithBffSession(handle, state.value, vi.fn())).rejects.toBeInstanceOf(
      BffSessionStoreUnavailableError,
    );
  });

  it("does not admit when credential decryption fails", async () => {
    const state = dependencies({
      admitDispatch: vi.fn(async () => true),
    });
    state.value.protector.open = vi.fn(async () => {
      throw new Error("key-provider diagnostic secret");
    });

    await expect(dispatchWithBffSession(handle, state.value, vi.fn())).rejects.toBeInstanceOf(
      BffCredentialReadError,
    );
    expect(state.value.admissionStore.admitDispatch).not.toHaveBeenCalled();
  });

  it("passes the observed credential generation so a stale refresh cannot dispatch", async () => {
    const state = dependencies({
      admitDispatch: vi.fn(async (input) => input.expectedCredentialVersion === 6),
    });

    await expect(dispatchWithBffSession(handle, state.value, vi.fn())).resolves.toBeNull();
    expect(state.value.admissionStore.admitDispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: record.sessionId,
        expectedCredentialVersion: 7,
      }),
    );
  });

  it("zeroizes the decrypted credential buffer after a successful dispatch", async () => {
    const state = dependencies({ admitDispatch: vi.fn(async () => true) });
    const plaintext = new TextEncoder().encode('{"refresh_token":"opaque"}');
    state.value.protector.open = vi.fn(async () => plaintext);

    await dispatchWithBffSession(handle, state.value, async ({ credentialPayload }) => {
      expect(credentialPayload).toBe(plaintext);
      expect(new TextDecoder().decode(credentialPayload)).toContain("opaque");
      return "sent";
    });

    expect([...plaintext]).toEqual(new Array(plaintext.length).fill(0));
  });

  it("zeroizes the decrypted credential buffer when dispatch throws", async () => {
    const state = dependencies({ admitDispatch: vi.fn(async () => true) });
    const plaintext = new TextEncoder().encode('{"refresh_token":"opaque"}');
    state.value.protector.open = vi.fn(async () => plaintext);

    await expect(
      dispatchWithBffSession(handle, state.value, async () => {
        throw new Error("downstream failure");
      }),
    ).rejects.toThrow("downstream failure");

    expect([...plaintext]).toEqual(new Array(plaintext.length).fill(0));
  });

});
