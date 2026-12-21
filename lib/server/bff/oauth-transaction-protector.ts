import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import type {
  BffOAuthTransaction,
  BffOAuthTransactionProtector,
} from "@/lib/server/bff/oauth-flow";

export class BffOAuthTransactionProtectionError extends Error {
  constructor() {
    super("OAuth transaction protection is unavailable");
    this.name = "BffOAuthTransactionProtectionError";
  }
}

type ProtectorOptions = {
  activeKeyId: string;
  keys: ReadonlyMap<string, Uint8Array>;
};

const PURPOSE = "ondar-bff-oauth-transaction:v1";
const STATE_PATTERN = /^[A-Za-z0-9._~-]{32,128}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function decodeCanonical(value: string, minBytes: number, maxBytes: number): Buffer {
  if (!BASE64URL_PATTERN.test(value)) throw new BffOAuthTransactionProtectionError();
  const decoded = Buffer.from(value, "base64url");
  if (
    decoded.byteLength < minBytes ||
    decoded.byteLength > maxBytes ||
    decoded.toString("base64url") !== value
  ) {
    throw new BffOAuthTransactionProtectionError();
  }
  return decoded;
}

function encodeState(state: string): string {
  return Buffer.from(state, "utf8").toString("base64url");
}

function decodeState(value: string): string {
  const decoded = decodeCanonical(value, 24, 128);
  try {
    const state = decoded.toString("utf8");
    if (!STATE_PATTERN.test(state) || encodeState(state) !== value) {
      throw new BffOAuthTransactionProtectionError();
    }
    return state;
  } finally {
    decoded.fill(0);
  }
}

function associatedData(state: string): Buffer {
  if (!STATE_PATTERN.test(state)) throw new BffOAuthTransactionProtectionError();
  return Buffer.from(`${PURPOSE}:${state}`, "utf8");
}

/**
 * AES-256-GCM protector for short-lived browser OAuth transactions.
 * v2 base64url-encodes state before placing it in the dot-delimited envelope.
 * v1 remains readable during the short cookie lifetime for compatibility.
 */
export function createAesGcmOAuthTransactionProtector(
  options: ProtectorOptions,
): BffOAuthTransactionProtector {
  if (
    !options ||
    !KEY_ID_PATTERN.test(options.activeKeyId) ||
    !(options.keys instanceof Map) ||
    !options.keys.has(options.activeKeyId)
  ) {
    throw new BffOAuthTransactionProtectionError();
  }

  const keys = new Map<string, Buffer>();
  for (const [keyId, key] of options.keys) {
    if (
      !KEY_ID_PATTERN.test(keyId) ||
      !(key instanceof Uint8Array) ||
      key.byteLength !== 32
    ) {
      throw new BffOAuthTransactionProtectionError();
    }
    keys.set(keyId, Buffer.from(key));
  }

  const activeKey = keys.get(options.activeKeyId);
  if (!activeKey) throw new BffOAuthTransactionProtectionError();

  return Object.freeze({
    async seal(transaction: BffOAuthTransaction): Promise<string> {
      try {
        if (!transaction || !STATE_PATTERN.test(transaction.state)) {
          throw new BffOAuthTransactionProtectionError();
        }
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", activeKey, iv);
        cipher.setAAD(associatedData(transaction.state));
        const ciphertext = Buffer.concat([
          cipher.update(JSON.stringify(transaction), "utf8"),
          cipher.final(),
        ]);
        const tag = cipher.getAuthTag();
        const envelope = [
          "v2",
          options.activeKeyId,
          encodeState(transaction.state),
          iv.toString("base64url"),
          ciphertext.toString("base64url"),
          tag.toString("base64url"),
        ].join(".");
        if (envelope.length > 3000) throw new BffOAuthTransactionProtectionError();
        return envelope;
      } catch {
        throw new BffOAuthTransactionProtectionError();
      }
    },

    async open(value: string): Promise<unknown> {
      try {
        if (typeof value !== "string" || value.length > 3000) {
          throw new BffOAuthTransactionProtectionError();
        }
        const parts = value.split(".");
        if (parts.length !== 6 || (parts[0] !== "v1" && parts[0] !== "v2")) {
          throw new BffOAuthTransactionProtectionError();
        }
        const [version, keyId, statePart, ivPart, ciphertextPart, tagPart] = parts;
        const state = version === "v2" ? decodeState(statePart) : statePart;
        if (!KEY_ID_PATTERN.test(keyId) || !STATE_PATTERN.test(state)) {
          throw new BffOAuthTransactionProtectionError();
        }
        const key = keys.get(keyId);
        if (!key) throw new BffOAuthTransactionProtectionError();
        const iv = decodeCanonical(ivPart, 12, 12);
        let ciphertext: Buffer | null = null;
        let tag: Buffer | null = null;
        let plaintext: Buffer | null = null;
        try {
          ciphertext = decodeCanonical(ciphertextPart, 2, 2048);
          tag = decodeCanonical(tagPart, 16, 16);
          const decipher = createDecipheriv("aes-256-gcm", key, iv);
          decipher.setAAD(associatedData(state));
          decipher.setAuthTag(tag);
          plaintext = Buffer.concat([
            decipher.update(ciphertext),
            decipher.final(),
          ]);
          const parsed: unknown = JSON.parse(plaintext.toString("utf8"));
          if (
            !parsed ||
            typeof parsed !== "object" ||
            !("state" in parsed) ||
            parsed.state !== state
          ) {
            throw new BffOAuthTransactionProtectionError();
          }
          return parsed;
        } finally {
          iv.fill(0);
          ciphertext?.fill(0);
          tag?.fill(0);
          plaintext?.fill(0);
        }
      } catch {
        throw new BffOAuthTransactionProtectionError();
      }
    },
  });
}
