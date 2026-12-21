import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  BffOAuthTransactionProtectionError,
  createAesGcmOAuthTransactionProtector,
} from "@/lib/server/bff/oauth-transaction-protector";
import type { BffOAuthTransaction } from "@/lib/server/bff/oauth-flow";

const KEY_ID = "oauth-2026-01";
const KEY = new Uint8Array(32).fill(7);
const OLD_KEY_ID = "oauth-2025-12";
const OLD_KEY = new Uint8Array(32).fill(9);

const transaction: BffOAuthTransaction = {
  version: 1,
  provider: "google",
  state: "s".repeat(43),
  codeVerifier: "v".repeat(64),
  redirectUri: "https://app.getondar.com/api/auth/callback/google",
  issuedAt: 1_800_000_000,
  expiresAt: 1_800_000_600,
};

describe("AES-256-GCM BFF OAuth transaction protector", () => {
  it("round-trips a transaction in a cookie-safe authenticated envelope", async () => {
    const protector = createAesGcmOAuthTransactionProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });

    const sealed = await protector.seal(transaction);

    expect(sealed).toMatch(/^v2\.oauth-2026-01\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(sealed.length).toBeLessThanOrEqual(3000);
    expect(await protector.open(sealed)).toEqual(transaction);
  });



  it("continues to read existing v1 envelopes during the short cookie lifetime", async () => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", KEY, iv);
    cipher.setAAD(Buffer.from(`ondar-bff-oauth-transaction:v1:${transaction.state}`, "utf8"));
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(transaction), "utf8"),
      cipher.final(),
    ]);
    const legacyEnvelope = [
      "v1",
      KEY_ID,
      transaction.state,
      iv.toString("base64url"),
      ciphertext.toString("base64url"),
      cipher.getAuthTag().toString("base64url"),
    ].join(".");
    const protector = createAesGcmOAuthTransactionProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });

    expect(await protector.open(legacyEnvelope)).toEqual(transaction);
  });

  it("round-trips Google's signed state containing a dot", async () => {
    const protector = createAesGcmOAuthTransactionProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });
    const signedState: BffOAuthTransaction = {
      ...transaction,
      state: "raw_state_value_12345678901234567890.0123456789abcdef",
    };
    const sealed = await protector.seal(signedState);
    expect(sealed.split(".")).toHaveLength(6);
    expect(await protector.open(sealed)).toEqual(signedState);
  });

  it("uses a fresh nonce for every encryption", async () => {
    const protector = createAesGcmOAuthTransactionProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });

    const first = await protector.seal(transaction);
    const second = await protector.seal(transaction);

    expect(first).not.toBe(second);
    expect(await protector.open(first)).toEqual(transaction);
    expect(await protector.open(second)).toEqual(transaction);
  });

  it("authenticates ciphertext, tag and state binding", async () => {
    const protector = createAesGcmOAuthTransactionProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });
    const sealed = await protector.seal(transaction);
    const parts = sealed.split(".");
    parts[4] = parts[4].slice(0, -1) + (parts[4].endsWith("A") ? "B" : "A");

    await expect(protector.open(parts.join("."))).rejects.toBeInstanceOf(
      BffOAuthTransactionProtectionError,
    );
    await expect(protector.open([parts[0], parts[1], Buffer.from("x".repeat(43)).toString("base64url"), parts[3], parts[4], parts[5]].join("."))).rejects.toBeInstanceOf(
      BffOAuthTransactionProtectionError,
    );
  });

  it("supports an explicit previous-key allowlist during rotation", async () => {
    const oldProtector = createAesGcmOAuthTransactionProtector({
      activeKeyId: OLD_KEY_ID,
      keys: new Map([[OLD_KEY_ID, OLD_KEY]]),
    });
    const sealedWithOldKey = await oldProtector.seal(transaction);
    const rotated = createAesGcmOAuthTransactionProtector({
      activeKeyId: KEY_ID,
      keys: new Map([
        [KEY_ID, KEY],
        [OLD_KEY_ID, OLD_KEY],
      ]),
    });

    expect(await rotated.open(sealedWithOldKey)).toEqual(transaction);
    expect((await rotated.seal(transaction)).startsWith(`v2.${KEY_ID}.`)).toBe(true);
  });

  it("rejects unknown key IDs and malformed key configuration", async () => {
    const protector = createAesGcmOAuthTransactionProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, KEY]]),
    });
    const sealed = await protector.seal(transaction);

    await expect(protector.open(sealed.replace(KEY_ID, "unknown-key"))).rejects.toBeInstanceOf(
      BffOAuthTransactionProtectionError,
    );
    expect(() => createAesGcmOAuthTransactionProtector({
      activeKeyId: KEY_ID,
      keys: new Map([[KEY_ID, new Uint8Array(16)]]),
    })).toThrow(BffOAuthTransactionProtectionError);
  });
});
