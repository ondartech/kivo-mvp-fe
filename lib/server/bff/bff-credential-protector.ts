import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import {
  BFF_CREDENTIAL_PROTECTION_PURPOSE,
  type BffCredentialEnvelope,
  type BffCredentialProtectionContext,
  type BffCredentialProtector,
} from "@/lib/server/bff/session-contract";

export class BffCredentialProtectionError extends Error {
  constructor() {
    super("BFF credential protection is unavailable");
    this.name = "BffCredentialProtectionError";
  }
}

type ProtectorOptions = {
  activeKeyId: string;
  keys: ReadonlyMap<string, Uint8Array>;
};

const ALGORITHM = "A256GCM";
const PURPOSE = "ondar-bff-session-credentials:v1";
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAX_PLAINTEXT_BYTES = 48_000;
const MAX_ENVELOPE_BYTES = 65_536;

function contextAad(context: BffCredentialProtectionContext): Buffer {
  if (
    !context ||
    context.purpose !== BFF_CREDENTIAL_PROTECTION_PURPOSE ||
    !SESSION_ID_PATTERN.test(context.sessionId)
  ) {
    throw new BffCredentialProtectionError();
  }
  return Buffer.from(
    `${PURPOSE}:${context.sessionId}:${context.purpose}`,
    "utf8",
  );
}

function decodeCanonical(value: string): Buffer {
  if (!BASE64URL_PATTERN.test(value)) {
    throw new BffCredentialProtectionError();
  }
  const decoded = Buffer.from(value, "base64url");
  if (
    decoded.byteLength < 29 ||
    decoded.byteLength > MAX_ENVELOPE_BYTES ||
    decoded.toString("base64url") !== value
  ) {
    throw new BffCredentialProtectionError();
  }
  return decoded;
}

/**
 * AES-256-GCM protector for the Core access/refresh credential payload.
 * The envelope is bound to one session ID and the fixed BFF credential
 * purpose. Active and previous key IDs are explicitly supplied by composition.
 */
export function createAesGcmBffCredentialProtector(
  options: ProtectorOptions,
): BffCredentialProtector {
  if (
    !options ||
    !KEY_ID_PATTERN.test(options.activeKeyId) ||
    !(options.keys instanceof Map) ||
    !options.keys.has(options.activeKeyId)
  ) {
    throw new BffCredentialProtectionError();
  }

  const keys = new Map<string, Buffer>();
  for (const [keyId, key] of options.keys) {
    if (
      !KEY_ID_PATTERN.test(keyId) ||
      !(key instanceof Uint8Array) ||
      key.byteLength !== 32
    ) {
      throw new BffCredentialProtectionError();
    }
    keys.set(keyId, Buffer.from(key));
  }

  const activeKey = keys.get(options.activeKeyId);
  if (!activeKey) throw new BffCredentialProtectionError();

  return Object.freeze({
    async seal(
      plaintext: Uint8Array,
      context: BffCredentialProtectionContext,
    ): Promise<BffCredentialEnvelope> {
      try {
        if (
          !(plaintext instanceof Uint8Array) ||
          plaintext.byteLength < 1 ||
          plaintext.byteLength > MAX_PLAINTEXT_BYTES
        ) {
          throw new BffCredentialProtectionError();
        }
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", activeKey, iv);
        cipher.setAAD(contextAad(context));
        const encrypted = Buffer.concat([
          cipher.update(plaintext),
          cipher.final(),
        ]);
        const packed = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
        const ciphertext = packed.toString("base64url");
        packed.fill(0);
        if (ciphertext.length > MAX_ENVELOPE_BYTES) {
          throw new BffCredentialProtectionError();
        }
        return {
          version: 1,
          keyId: options.activeKeyId,
          algorithm: ALGORITHM,
          ciphertext,
        };
      } catch {
        throw new BffCredentialProtectionError();
      }
    },

    async open(
      envelope: BffCredentialEnvelope,
      context: BffCredentialProtectionContext,
    ): Promise<Uint8Array> {
      try {
        if (
          !envelope ||
          envelope.version !== 1 ||
          envelope.algorithm !== ALGORITHM ||
          !KEY_ID_PATTERN.test(envelope.keyId) ||
          typeof envelope.ciphertext !== "string" ||
          envelope.ciphertext.length > MAX_ENVELOPE_BYTES
        ) {
          throw new BffCredentialProtectionError();
        }
        const key = keys.get(envelope.keyId);
        if (!key) throw new BffCredentialProtectionError();
        const packed = decodeCanonical(envelope.ciphertext);
        try {
          const iv = packed.subarray(0, 12);
          const tag = packed.subarray(12, 28);
          const encrypted = packed.subarray(28);
          const decipher = createDecipheriv("aes-256-gcm", key, iv);
          decipher.setAAD(contextAad(context));
          decipher.setAuthTag(tag);
          const plaintext = Buffer.concat([
            decipher.update(encrypted),
            decipher.final(),
          ]);
          try {
            if (plaintext.byteLength < 1 || plaintext.byteLength > MAX_PLAINTEXT_BYTES) {
              throw new BffCredentialProtectionError();
            }
            return new Uint8Array(plaintext);
          } finally {
            plaintext.fill(0);
          }
        } finally {
          packed.fill(0);
        }
      } catch {
        throw new BffCredentialProtectionError();
      }
    },
  });
}
