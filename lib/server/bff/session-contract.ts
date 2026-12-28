import { createHmac, randomBytes } from "node:crypto";

export const BFF_SESSION_COOKIE_NAME = "__Host-ondar_session";
export const BFF_SESSION_ABSOLUTE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const BFF_SESSION_HANDLE_BYTES = 32;
export const BFF_CREDENTIAL_PROTECTION_PURPOSE = "ondar-bff-session-credentials" as const;

const HANDLE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type BffCredentialEnvelope = {
  version: 1;
  keyId: string;
  algorithm: string;
  ciphertext: string;
};

export type BffCredentialProtectionContext = {
  sessionId: string;
  purpose: typeof BFF_CREDENTIAL_PROTECTION_PURPOSE;
};

export interface BffCredentialProtector {
  /**
   * Authenticated encryption must bind the envelope to both context fields.
   * Implementations must never return plaintext in envelope metadata.
   */
  seal(
    plaintext: Uint8Array,
    context: BffCredentialProtectionContext,
  ): Promise<BffCredentialEnvelope>;

  /** Authentication/decryption failure must reject; never return partial plaintext. */
  open(
    envelope: BffCredentialEnvelope,
    context: BffCredentialProtectionContext,
  ): Promise<Uint8Array>;
}

export type BffSessionRecord = {
  sessionId: string;
  handleDigest: string;
  credentialEnvelope: BffCredentialEnvelope;
  createdAt: string;
  lastActivityAt: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  /** Credential-generation version; idle activity updates do not advance it. */
  version: number;
  revokedAt: string | null;
  revocationReason: string | null;
};

export type CreateBffSession = {
  sessionId: string;
  handleDigest: string;
  credentialEnvelope: BffCredentialEnvelope;
  absoluteExpiresAt: string;
  idleTtlSeconds: number;
};

export type ReplaceBffCredentials = {
  sessionId: string;
  expectedVersion: number;
  refreshAttemptId: string;
  credentialEnvelope: BffCredentialEnvelope;
  idleTtlSeconds: number;
};

export type BffRefreshClaimStatus =
  | "ACQUIRED"
  | "IN_PROGRESS"
  | "STALE"
  | "OUTCOME_UNKNOWN";

export type BffRefreshClaimResult = {
  status: BffRefreshClaimStatus;
  leaseExpiresAt: string | null;
};

export interface BffSessionStore {
  /**
   * Commit one durable record with unique sessionId and handleDigest.
   * Use authoritative database time for created/last-activity/idle-expiry
   * values and reject absoluteExpiresAt unless it is future and <= DB now + 7d.
   * Resolve success only after commit. An ambiguous error must never be treated
   * as proof that no row was committed; caller must not issue a cookie.
   */
  create(session: CreateBffSession): Promise<BffSessionRecord>;

  /**
   * Query shared authoritative state using DB time and active predicates:
   * revoked_at IS NULL, idle_expires_at > DB now, absolute_expires_at > DB now.
   * No positive process-local cache may authorize a session.
   */
  findActiveByDigest(handleDigest: string): Promise<BffSessionRecord | null>;

  /**
   * Atomic compare-and-swap in one transaction/statement:
   * match sessionId + expectedVersion + active/unexpired state; replace the
   * envelope; set last_activity_at and idle expiry from DB time (capped by
   * absolute expiry); increment the credential version exactly once. False
   * means the credential generation changed or the session is inactive.
   */
  replaceCredentials(input: ReplaceBffCredentials): Promise<boolean>;

  /**
   * Acquire one durable per-session refresh lease for the observed credential
   * generation. The same attempt ID is idempotent; a competing live attempt
   * returns IN_PROGRESS. An expired lease must revoke the session as ambiguous.
   */
  claimRefresh(
    sessionId: string,
    expectedVersion: number,
    attemptId: string,
  ): Promise<BffRefreshClaimResult>;

  /**
   * Release only the matching unexpired lease when Core confirms that token
   * rotation was not dispatched. Expired leases revoke the session.
   */
  releaseRefresh(
    sessionId: string,
    expectedVersion: number,
    attemptId: string,
  ): Promise<boolean>;

  /**
   * Atomic activity renewal using DB time; require active/unexpired state and
   * the observed credential version, but do not increment that version. Touch
   * and credential replacement must not conflict solely because ordinary
   * activity occurred. Set idle expiry to LEAST(DB now + idleTtlSeconds,
   * absolute_expires_at). A credential replacement or revocation racing this
   * operation may cause it to return false.
   */
  touch(
    sessionId: string,
    expectedVersion: number,
    idleTtlSeconds: number,
  ): Promise<boolean>;

  /**
   * Revoke atomically against current shared state using DB time, independent
   * of stale caller versions. Revocation wins races with touch/credential CAS.
   * Return true when the session exists and is durably revoked, including an
   * already-revoked record (idempotent confirmation); return false only when
   * the session record cannot be found. Durable visibility across replicas is
   * required before success.
   */
  revoke(sessionId: string, reason: string): Promise<boolean>;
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
