import { describe, expect, it } from "vitest";

import {
  BffCredentialProtectionError,
  createAesGcmBffCredentialProtector,
} from "@/lib/server/bff/bff-credential-protector";
import { BFF_CREDENTIAL_PROTECTION_PURPOSE } from "@/lib/server/bff/session-contract";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION_ID = "22222222-2222-4222-8222-222222222222";
const KEY_ID = "credential-2026-01";
const KEY = new Uint8Array(32).fill(7);
const OLD_KEY_ID = "credential-2025-12";
const OLD_KEY = new Uint8Array(32).fill(9);
const context = {
  sessionId: SESSION_ID,
  purpose: BFF_CREDENTIAL_PROTECTION_PURPOSE,
} as const;
const payload = new TextEncoder().encode(
  JSON.stringify({ access_token: "access-secret", refresh_token: "refresh-secret" }),
);

describe("AES-256-GCM BFF credential protector", () => {
  it("round-trips credentials without placing plaintext in the envelope", async () => {
    const protector = createAesGcmBffCredentialProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });

    const envelope = await protector.seal(payload, context);

    expect(envelope.version).toBe(1);
    expect(envelope.keyId).toBe(KEY_ID);
    expect(envelope.algorithm).toBe("A256GCM");
    expect(envelope.ciphertext).not.toContain("access-secret");
    expect(await protector.open(envelope, context)).toEqual(payload);
  });

  it("uses a unique nonce for each encryption", async () => {
    const protector = createAesGcmBffCredentialProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });

    const first = await protector.seal(payload, context);
    const second = await protector.seal(payload, context);

    expect(first.ciphertext).not.toBe(second.ciphertext);
  });

  it("binds ciphertext to the session ID and purpose", async () => {
    const protector = createAesGcmBffCredentialProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });
    const envelope = await protector.seal(payload, context);

    await expect(protector.open(envelope, {
      sessionId: OTHER_SESSION_ID,
      purpose: BFF_CREDENTIAL_PROTECTION_PURPOSE,
    })).rejects.toBeInstanceOf(BffCredentialProtectionError);
    await expect(protector.open(envelope, {
      sessionId: SESSION_ID,
      purpose: "other-purpose" as typeof BFF_CREDENTIAL_PROTECTION_PURPOSE,
    })).rejects.toBeInstanceOf(BffCredentialProtectionError);
  });

  it("rejects modified ciphertext and unknown key IDs", async () => {
    const protector = createAesGcmBffCredentialProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });
    const envelope = await protector.seal(payload, context);
    const altered = {
      ...envelope,
      ciphertext:
        envelope.ciphertext.slice(0, -1) +
        (envelope.ciphertext.endsWith("A") ? "B" : "A"),
    };

    await expect(protector.open(altered, context)).rejects.toBeInstanceOf(
      BffCredentialProtectionError,
    );
    await expect(protector.open({
      ...envelope,
      keyId: "unknown-key",
    }, context)).rejects.toBeInstanceOf(BffCredentialProtectionError);
  });

  it("supports explicit previous-key decryption while encrypting with the active key", async () => {
    const oldProtector = createAesGcmBffCredentialProtector({
      activeKeyId: OLD_KEY_ID,
      keys: new Map([[OLD_KEY_ID, OLD_KEY]]),
    });
    const oldEnvelope = await oldProtector.seal(payload, context);
    const rotated = createAesGcmBffCredentialProtector({
      activeKeyId: KEY_ID,
      keys: new Map([
        [KEY_ID, KEY],
        [OLD_KEY_ID, OLD_KEY],
      ]),
    });

    expect(await rotated.open(oldEnvelope, context)).toEqual(payload);
    expect((await rotated.seal(payload, context)).keyId).toBe(KEY_ID);
  });

  it("rejects invalid key material and oversized plaintext", async () => {
    expect(() => createAesGcmBffCredentialProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, new Uint8Array(16)]]),
    })).toThrow(BffCredentialProtectionError);

    const protector = createAesGcmBffCredentialProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });
    await expect(protector.seal(new Uint8Array(48_001), context)).rejects.toBeInstanceOf(
      BffCredentialProtectionError,
    );
  });
});
