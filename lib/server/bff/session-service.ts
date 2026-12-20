import { randomUUID } from "node:crypto";

import {
  BFF_CREDENTIAL_PROTECTION_PURPOSE,
  BFF_SESSION_ABSOLUTE_TTL_SECONDS,
  createBffSessionHandle,
  digestBffSessionHandle,
  type BffCredentialEnvelope,
  type BffCredentialProtector,
  type BffRefreshClaimResult,
  type BffSessionRecord,
  type BffSessionStore,
} from "@/lib/server/bff/session-contract";

export type BffSessionRevocationReason =
  | "logout"
  | "refresh_outcome_ambiguous"
  | "credential_store_outcome_ambiguous"
  | "security_response";

export type BffSessionDependencies = {
  store: BffSessionStore;
  protector: BffCredentialProtector;
  lookupKey: Uint8Array;
  now?: () => Date;
  idleTtlSeconds?: number;
};

export type CreateBffSessionInput = {
  /** Serialized Core credential payload; it is sealed before store insertion. */
  credentialPayload: Uint8Array;
  coreAbsoluteExpiresAt?: string;
};

export type CreatedBffSession = {
  sessionId: string;
  handle: string;
  absoluteExpiresAt: string;
  idleExpiresAt: string;
};

function validEnvelope(value: BffCredentialEnvelope): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    value.version === 1 &&
    typeof value.keyId === "string" &&
    value.keyId.length > 0 &&
    value.keyId.length <= 128 &&
    typeof value.algorithm === "string" &&
    value.algorithm.length > 0 &&
    value.algorithm.length <= 64 &&
    typeof value.ciphertext === "string" &&
    value.ciphertext.length > 0 &&
    value.ciphertext.length <= 65536
  );
}

function sameEnvelope(
  left: BffCredentialEnvelope,
  right: BffCredentialEnvelope,
): boolean {
  return (
    validEnvelope(left) &&
    validEnvelope(right) &&
    left.version === right.version &&
    left.keyId === right.keyId &&
    left.algorithm === right.algorithm &&
    left.ciphertext === right.ciphertext
  );
}

function getNow(dependencies: BffSessionDependencies): Date {
  const value = (dependencies.now ?? (() => new Date()))();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new Error("Invalid BFF session clock");
  }
  return value;
}

function getIdleTtl(dependencies: BffSessionDependencies): number {
  const ttl = dependencies.idleTtlSeconds ?? BFF_SESSION_ABSOLUTE_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > BFF_SESSION_ABSOLUTE_TTL_SECONDS) {
    throw new Error("BFF idle lifetime is outside the approved bound");
  }
  return ttl;
}

function getProtector(dependencies: BffSessionDependencies): BffCredentialProtector {
  const protector = dependencies.protector;
  if (
    !protector ||
    typeof protector.seal !== "function" ||
    typeof protector.open !== "function"
  ) {
    throw new Error("BFF credential protector is unavailable");
  }
  return protector;
}

function protectionContext(sessionId: string) {
  return {
    sessionId,
    purpose: BFF_CREDENTIAL_PROTECTION_PURPOSE,
  } as const;
}

export async function createBffSession(
  input: CreateBffSessionInput,
  dependencies: BffSessionDependencies,
): Promise<CreatedBffSession> {
  if (!(input.credentialPayload instanceof Uint8Array) || input.credentialPayload.byteLength === 0) {
    throw new Error("BFF credential payload must be non-empty bytes");
  }

  const now = getNow(dependencies);
  const nowMs = now.getTime();
  const absoluteBoundMs = nowMs + BFF_SESSION_ABSOLUTE_TTL_SECONDS * 1000;
  const requestedCoreExpiry = input.coreAbsoluteExpiresAt
    ? Date.parse(input.coreAbsoluteExpiresAt)
    : absoluteBoundMs;

  if (
    !Number.isFinite(requestedCoreExpiry) ||
    requestedCoreExpiry <= nowMs ||
    requestedCoreExpiry > absoluteBoundMs
  ) {
    throw new Error("Core session expiry is outside the BFF session bound");
  }

  const idleTtlSeconds = getIdleTtl(dependencies);
  const sessionId = randomUUID();
  const handle = createBffSessionHandle();
  const handleDigest = digestBffSessionHandle(handle, dependencies.lookupKey);
  let credentialEnvelope: BffCredentialEnvelope;
  try {
    credentialEnvelope = await getProtector(dependencies).seal(
      input.credentialPayload,
      protectionContext(sessionId),
    );
  } catch {
    throw new BffCredentialProtectionUnavailableError();
  }

  if (!validEnvelope(credentialEnvelope)) {
    throw new Error("Credential protector returned an invalid envelope");
  }

  // The store owns creation/idle timestamps and validates expiry against DB time.
  let record: BffSessionRecord;
  try {
    record = await dependencies.store.create({
      sessionId,
      handleDigest,
      credentialEnvelope,
      absoluteExpiresAt: new Date(requestedCoreExpiry).toISOString(),
      idleTtlSeconds,
    });
  } catch {
    // The insert may have committed even if its acknowledgement was lost.
    // Attempt idempotent cleanup, but never expose the handle or issue a cookie.
    const invalidationConfirmed = await invalidateAmbiguousSessionCreation(
      sessionId,
      dependencies,
    );
    throw new BffSessionCreationOutcomeAmbiguousError(invalidationConfirmed);
  }

  const createdAtMs =
    record && typeof record.createdAt === "string"
      ? Date.parse(record.createdAt)
      : Number.NaN;
  const lastActivityAtMs =
    record && typeof record.lastActivityAt === "string"
      ? Date.parse(record.lastActivityAt)
      : Number.NaN;
  const idleExpiryMs =
    record && typeof record.idleExpiresAt === "string"
      ? Date.parse(record.idleExpiresAt)
      : Number.NaN;
  const storedAbsoluteExpiryMs =
    record && typeof record.absoluteExpiresAt === "string"
      ? Date.parse(record.absoluteExpiresAt)
      : Number.NaN;

  const validCreatedRecord =
    record !== null &&
    typeof record === "object" &&
    record.sessionId === sessionId &&
    record.handleDigest === handleDigest &&
    sameEnvelope(record.credentialEnvelope, credentialEnvelope) &&
    record.version === 1 &&
    record.revokedAt === null &&
    record.revocationReason === null &&
    Number.isFinite(createdAtMs) &&
    Number.isFinite(lastActivityAtMs) &&
    Number.isFinite(idleExpiryMs) &&
    storedAbsoluteExpiryMs === requestedCoreExpiry &&
    lastActivityAtMs >= createdAtMs &&
    idleExpiryMs > lastActivityAtMs &&
    idleExpiryMs <= storedAbsoluteExpiryMs;

  if (!validCreatedRecord) {
    const invalidationConfirmed = await invalidateAmbiguousSessionCreation(
      sessionId,
      dependencies,
    );
    throw new BffSessionCreationOutcomeAmbiguousError(invalidationConfirmed);
  }

  return {
    sessionId,
    handle,
    absoluteExpiresAt: record.absoluteExpiresAt,
    idleExpiresAt: record.idleExpiresAt,
  };
}

/**
 * Resolve only through authoritative shared-store state. The store query must
 * enforce expiry/revocation using DB time; this layer validates the snapshot.
 */
export async function resolveBffSession(
  handle: string | null | undefined,
  dependencies: BffSessionDependencies,
): Promise<BffSessionRecord | null> {
  if (!handle || handle.length > 128) return null;
  if (!(dependencies.lookupKey instanceof Uint8Array) || dependencies.lookupKey.byteLength < 32) {
    throw new Error("BFF session lookup key is unavailable or invalid");
  }

  let digest: string;
  try {
    digest = digestBffSessionHandle(handle, dependencies.lookupKey);
  } catch {
    return null;
  }

  let record: BffSessionRecord | null;
  try {
    record = await dependencies.store.findActiveByDigest(digest);
  } catch {
    throw new BffSessionStoreUnavailableError();
  }
  if (
    !record ||
    record.handleDigest !== digest ||
    typeof record.sessionId !== "string" ||
    record.sessionId.length === 0 ||
    !Number.isSafeInteger(record.version) ||
    record.version < 1 ||
    record.revokedAt !== null ||
    !validEnvelope(record.credentialEnvelope)
  ) {
    return null;
  }

  const createdAt = Date.parse(record.createdAt);
  const lastActivityAt = Date.parse(record.lastActivityAt);
  const idleExpiry = Date.parse(record.idleExpiresAt);
  const absoluteExpiry = Date.parse(record.absoluteExpiresAt);
  if (
    !/^[a-f0-9]{64}$/.test(record.handleDigest) ||
    record.revocationReason !== null ||
    !Number.isFinite(createdAt) ||
    !Number.isFinite(lastActivityAt) ||
    !Number.isFinite(idleExpiry) ||
    !Number.isFinite(absoluteExpiry) ||
    lastActivityAt < createdAt ||
    idleExpiry <= lastActivityAt ||
    idleExpiry > absoluteExpiry
  ) {
    return null;
  }

  return record;
}

export class BffCredentialProtectionUnavailableError extends Error {
  constructor() {
    super("BFF credential protection is temporarily unavailable");
    this.name = "BffCredentialProtectionUnavailableError";
  }
}

export class BffSessionStoreUnavailableError extends Error {
  constructor() {
    super("BFF session state is temporarily unavailable");
    this.name = "BffSessionStoreUnavailableError";
  }
}

export class BffSessionCreationOutcomeAmbiguousError extends Error {
  readonly sessionInvalidationConfirmed: boolean;

  constructor(sessionInvalidationConfirmed = false) {
    super("BFF session creation outcome is ambiguous; no browser session cookie may be issued");
    this.name = "BffSessionCreationOutcomeAmbiguousError";
    this.sessionInvalidationConfirmed = sessionInvalidationConfirmed;
  }
}

async function invalidateAmbiguousSessionCreation(
  sessionId: string,
  dependencies: BffSessionDependencies,
): Promise<boolean> {
  try {
    // The store contract makes this idempotent. A false result is not treated
    // as proof that a concurrently committing create can never become visible.
    return await dependencies.store.revoke(sessionId, "security_response");
  } catch {
    return false;
  }
}

export class BffCredentialReadError extends Error {
  constructor() {
    super("BFF credentials are temporarily unavailable");
    this.name = "BffCredentialReadError";
  }
}

export async function readBffCredentialPayload(
  handle: string | null | undefined,
  dependencies: BffSessionDependencies,
): Promise<Uint8Array | null> {
  const record = await resolveBffSession(handle, dependencies);
  if (!record) return null;

  try {
    const plaintext = await getProtector(dependencies).open(
      record.credentialEnvelope,
      protectionContext(record.sessionId),
    );
    if (!(plaintext instanceof Uint8Array) || plaintext.byteLength === 0) {
      if (plaintext instanceof Uint8Array) plaintext.fill(0);
      throw new Error("Invalid credential plaintext");
    }
    return plaintext;
  } catch {
    // Provider/key/authentication diagnostics must not escape through route errors.
    throw new BffCredentialReadError();
  }
}

/**
 * Replace the encrypted Core credential pair using the credential-generation
 * version observed during lookup. Ordinary idle touches do not advance this
 * version; only credential replacement advances it. The store atomically
 * rejects stale credential writers and updates the envelope, activity timestamp,
 * idle expiry and credential version as one operation.
 */
export type BffCredentialReplacementFailureStage =
  | "credential_protection"
  | "store_commit"
  | "stale_compare_and_swap";

export class BffCredentialReplacementOutcomeAmbiguousError extends Error {
  readonly sessionInvalidationConfirmed: boolean;
  readonly failureStage: BffCredentialReplacementFailureStage;

  constructor(options: {
    failureStage: BffCredentialReplacementFailureStage;
    sessionInvalidationConfirmed: boolean;
  }) {
    super(
      "BFF credential replacement outcome is ambiguous; the session must be invalidated and the browser must reauthenticate",
    );
    this.name = "BffCredentialReplacementOutcomeAmbiguousError";
    this.failureStage = options.failureStage;
    this.sessionInvalidationConfirmed = options.sessionInvalidationConfirmed;
  }
}

async function invalidateAfterCredentialReplacementFailure(
  sessionId: string,
  dependencies: BffSessionDependencies,
): Promise<boolean> {
  try {
    return await dependencies.store.revoke(
      sessionId,
      "credential_store_outcome_ambiguous",
    );
  } catch {
    // Never attach storage/provider exception details to a caller-visible error.
    return false;
  }
}

export async function replaceBffCredentialPayload(
  handle: string | null | undefined,
  refreshAttemptId: string,
  credentialPayload: Uint8Array,
  dependencies: BffSessionDependencies,
): Promise<boolean> {
  if (!(credentialPayload instanceof Uint8Array) || credentialPayload.byteLength === 0) {
    throw new Error("BFF credential payload must be non-empty bytes");
  }

  const record = await resolveBffSession(handle, dependencies);
  if (!record) return false;

  let credentialEnvelope: BffCredentialEnvelope;
  try {
    credentialEnvelope = await getProtector(dependencies).seal(
      credentialPayload,
      protectionContext(record.sessionId),
    );
    if (!validEnvelope(credentialEnvelope)) {
      throw new Error("Credential protector returned an invalid envelope");
    }
  } catch {
    // This operation follows a successful remote credential rotation. Even
    // though the BFF store was not mutated, the predecessor Core refresh token
    // may already be consumed, so the old server-side pair is no longer safe.
    const invalidationConfirmed = await invalidateAfterCredentialReplacementFailure(
      record.sessionId,
      dependencies,
    );
    throw new BffCredentialReplacementOutcomeAmbiguousError({
      failureStage: "credential_protection",
      sessionInvalidationConfirmed: invalidationConfirmed,
    });
  }

  let replaced: boolean;
  try {
    replaced = await dependencies.store.replaceCredentials({
      sessionId: record.sessionId,
      expectedVersion: record.version,
      refreshAttemptId,
      credentialEnvelope,
      idleTtlSeconds: getIdleTtl(dependencies),
    });
  } catch {
    const invalidationConfirmed = await invalidateAfterCredentialReplacementFailure(
      record.sessionId,
      dependencies,
    );
    throw new BffCredentialReplacementOutcomeAmbiguousError({
      failureStage: "store_commit",
      sessionInvalidationConfirmed: invalidationConfirmed,
    });
  }

  if (replaced) return true;

  // A stale CAS after a remote refresh can leave the BFF unable to prove which
  // Core credential generation is durable. Revoke rather than retain a
  // potentially unusable predecessor credential pair.
  const invalidationConfirmed = await invalidateAfterCredentialReplacementFailure(
    record.sessionId,
    dependencies,
  );
  if (!invalidationConfirmed) {
    throw new BffCredentialReplacementOutcomeAmbiguousError({
      failureStage: "stale_compare_and_swap",
      sessionInvalidationConfirmed: false,
    });
  }

  return false;
}

export async function claimBffSessionRefresh(
  handle: string | null | undefined,
  expectedVersion: number,
  attemptId: string,
  dependencies: BffSessionDependencies,
): Promise<BffRefreshClaimResult | null> {
  const record = await resolveBffSession(handle, dependencies);
  if (!record) return null;
  if (record.version !== expectedVersion) {
    return { status: "STALE", leaseExpiresAt: null };
  }

  try {
    return await dependencies.store.claimRefresh(
      record.sessionId,
      record.version,
      attemptId,
    );
  } catch {
    throw new BffSessionStoreUnavailableError();
  }
}

export async function releaseBffSessionRefresh(
  handle: string | null | undefined,
  expectedVersion: number,
  attemptId: string,
  dependencies: BffSessionDependencies,
): Promise<boolean> {
  const record = await resolveBffSession(handle, dependencies);
  if (!record || record.version !== expectedVersion) return false;

  try {
    return await dependencies.store.releaseRefresh(
      record.sessionId,
      record.version,
      attemptId,
    );
  } catch {
    throw new BffSessionStoreUnavailableError();
  }
}

export async function touchBffSession(
  handle: string | null | undefined,
  dependencies: BffSessionDependencies,
): Promise<boolean> {
  const record = await resolveBffSession(handle, dependencies);
  if (!record) return false;

  try {
    return await dependencies.store.touch(
      record.sessionId,
      record.version,
      getIdleTtl(dependencies),
    );
  } catch {
    throw new BffSessionStoreUnavailableError();
  }
}

export async function revokeBffSession(
  handle: string | null | undefined,
  reason: BffSessionRevocationReason,
  dependencies: BffSessionDependencies,
): Promise<boolean> {
  const record = await resolveBffSession(handle, dependencies);
  if (!record) return false;

  try {
    return await dependencies.store.revoke(record.sessionId, reason);
  } catch {
    throw new BffSessionStoreUnavailableError();
  }
}
