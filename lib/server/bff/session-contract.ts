import { createHmac, randomBytes } from "node:crypto";

export const BFF_SESSION_COOKIE_NAME = "__Host-ondar_session";
export const BFF_SESSION_ABSOLUTE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const BFF_SESSION_HANDLE_BYTES = 32;

const HANDLE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type BffCredentialEnvelope = {
  version: 1;
  keyId: string;
  algorithm: string;
  ciphertext: string;
};

export type BffSessionRecord = {
  sessionId: string;
  handleDigest: string;
  credentialEnvelope: BffCredentialEnvelope;
  createdAt: string;
  lastActivityAt: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  version: number;
  revokedAt: string | null;
  revocationReason: string | null;
};

export type CreateBffSession = Omit<
  BffSessionRecord,
  "version" | "revokedAt" | "revocationReason"
> & {
  version: 1;
  revokedAt: null;
  revocationReason: null;
};

export type ReplaceBffCredentials = {
  sessionId: string;
  expectedVersion: number;
  credentialEnvelope: BffCredentialEnvelope;
  lastActivityAt: string;
  idleExpiresAt: string;
};

export interface BffSessionStore {
  /**
   * Must atomically insert a new session and enforce unique handleDigest.
   * Implementations must be shared across replicas and durable.
   */
  create(session: CreateBffSession): Promise<void>;

  /**
   * Must return only an active, non-expired record using authoritative store
   * time/state. A local in-process cache is not an authorization authority.
   */
  findActiveByDigest(
    handleDigest: string,
  ): Promise<BffSessionRecord | null>;

  /**
   * Compare-and-swap credential replacement. False means a stale writer lost;
   * it must not overwrite a newer credential envelope.
   */
  replaceCredentials(input: ReplaceBffCredentials): Promise<boolean>;

  /**
   * Atomically renew idle expiry only when the expected record version is current.
   */
  touch(
    sessionId: string,
    expectedVersion: number,
    lastActivityAt: string,
    idleExpiresAt: string,
  ): Promise<boolean>;

  /**
   * Revocation must be durable and visible to every BFF replica before success.
   */
  revoke(
    sessionId: string,
    reason: string,
    revokedAt: string,
  ): Promise<boolean>;
}

export type BffSessionCookieOptions = {
  httpOnly: true;
  secure: true;
  sameSite: "lax";
  path: "/";
  maxAge: number;
};

export function createBffSessionHandle(): string {
  return randomBytes(BFF_SESSION_HANDLE_BYTES).toString("base64url");
}

export function isCanonicalBffSessionHandle(handle: string): boolean {
  if (!HANDLE_PATTERN.test(handle)) return false;

  try {
    const decoded = Buffer.from(handle, "base64url");
    return (
      decoded.length === BFF_SESSION_HANDLE_BYTES &&
      decoded.toString("base64url") === handle
    );
  } catch {
    return false;
  }
}

export function digestBffSessionHandle(
  handle: string,
  lookupKey: Uint8Array,
): string {
  if (!(lookupKey instanceof Uint8Array) || lookupKey.byteLength < 32) {
    throw new Error("BFF session lookup key must contain at least 256 bits");
  }

  if (!isCanonicalBffSessionHandle(handle)) {
    throw new Error("Invalid BFF session handle");
  }

  return createHmac("sha256", lookupKey).update(handle, "utf8").digest("hex");
}

export function bffSessionCookieMaxAge(
  absoluteExpiresAt: string,
  nowMs = Date.now(),
): number {
  const expiryMs = Date.parse(absoluteExpiresAt);
  if (!Number.isFinite(expiryMs) || !Number.isFinite(nowMs)) {
    throw new Error("Invalid BFF session cookie expiry");
  }

  const remainingSeconds = Math.floor((expiryMs - nowMs) / 1000);
  if (
    remainingSeconds < 1 ||
    remainingSeconds > BFF_SESSION_ABSOLUTE_TTL_SECONDS
  ) {
    throw new Error("BFF session cookie expiry is outside the approved bound");
  }

  return remainingSeconds;
}

export function bffSessionCookieOptions(
  maxAgeSeconds = BFF_SESSION_ABSOLUTE_TTL_SECONDS,
): BffSessionCookieOptions {
  if (
    !Number.isInteger(maxAgeSeconds) ||
    maxAgeSeconds < 1 ||
    maxAgeSeconds > BFF_SESSION_ABSOLUTE_TTL_SECONDS
  ) {
    throw new Error("BFF session cookie lifetime is outside the approved bound");
  }

  return {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: maxAgeSeconds,
  };
}

export function bffSessionCookieClearOptions(): BffSessionCookieOptions {
  return {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  };
}
