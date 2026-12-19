import { randomUUID } from "node:crypto";

import {
  BFF_SESSION_ABSOLUTE_TTL_SECONDS,
  createBffSessionHandle,
  digestBffSessionHandle,
  type BffCredentialEnvelope,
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
  lookupKey: Uint8Array;
  now?: () => Date;
  idleTtlSeconds?: number;
};

export type CreateBffSessionInput = {
  credentialEnvelope: BffCredentialEnvelope;
  /** Optional earlier Core absolute expiry; it can never extend the BFF bound. */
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
    value.ciphertext.length <= 131072
  );
}

function getNow(dependencies: BffSessionDependencies): Date {
  const value = (dependencies.now ?? (() => new Date()))();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new Error("Invalid BFF session clock");
  }
  return value;
}

export async function createBffSession(
  input: CreateBffSessionInput,
  dependencies: BffSessionDependencies,
): Promise<CreatedBffSession> {
  if (!validEnvelope(input.credentialEnvelope)) {
    throw new Error("Invalid encrypted BFF credential envelope");
  }

  const now = getNow(dependencies);
  const nowMs = now.getTime();
  const absoluteBoundMs =
    nowMs + BFF_SESSION_ABSOLUTE_TTL_SECONDS * 1000;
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

  const idleTtlSeconds =
    dependencies.idleTtlSeconds ?? BFF_SESSION_ABSOLUTE_TTL_SECONDS;
  if (
    !Number.isInteger(idleTtlSeconds) ||
    idleTtlSeconds < 1 ||
    idleTtlSeconds > BFF_SESSION_ABSOLUTE_TTL_SECONDS
  ) {
    throw new Error("BFF idle lifetime is outside the approved bound");
  }

  const absoluteExpiresAt = new Date(requestedCoreExpiry).toISOString();
  const idleExpiresAt = new Date(
    Math.min(nowMs + idleTtlSeconds * 1000, requestedCoreExpiry),
  ).toISOString();
  const handle = createBffSessionHandle();
  const sessionId = randomUUID();
  const handleDigest = digestBffSessionHandle(handle, dependencies.lookupKey);

  await dependencies.store.create({
    sessionId,
    handleDigest,
    credentialEnvelope: input.credentialEnvelope,
    createdAt: now.toISOString(),
    lastActivityAt: now.toISOString(),
    idleExpiresAt,
    absoluteExpiresAt,
    version: 1,
    revokedAt: null,
    revocationReason: null,
  });

  return { sessionId, handle, absoluteExpiresAt, idleExpiresAt };
}

/**
 * Resolve the opaque cookie handle. Store lookup must enforce expiry and
 * revocation against authoritative shared state; this check is defense in depth.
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

  const record = await dependencies.store.findActiveByDigest(digest);
  if (
    !record ||
    record.handleDigest !== digest ||
    typeof record.sessionId !== "string" ||
    record.sessionId.length === 0 ||
    !Number.isSafeInteger(record.version) ||
    record.version < 1 ||
    record.revokedAt !== null
  ) return null;

  const nowMs = getNow(dependencies).getTime();
  const idleExpiry = Date.parse(record.idleExpiresAt);
  const absoluteExpiry = Date.parse(record.absoluteExpiresAt);
  if (
    !Number.isFinite(idleExpiry) ||
    !Number.isFinite(absoluteExpiry) ||
    idleExpiry <= nowMs ||
    absoluteExpiry <= nowMs ||
    idleExpiry > absoluteExpiry
  ) {
    return null;
  }

  return record;
}

export async function touchBffSession(
  handle: string | null | undefined,
  dependencies: BffSessionDependencies,
): Promise<boolean> {
  const record = await resolveBffSession(handle, dependencies);
  if (!record) return false;

  const now = getNow(dependencies);
  const absoluteExpiry = Date.parse(record.absoluteExpiresAt);
  const idleTtlSeconds =
    dependencies.idleTtlSeconds ?? BFF_SESSION_ABSOLUTE_TTL_SECONDS;
  if (
    !Number.isInteger(idleTtlSeconds) ||
    idleTtlSeconds < 1 ||
    idleTtlSeconds > BFF_SESSION_ABSOLUTE_TTL_SECONDS
  ) {
    throw new Error("BFF idle lifetime is outside the approved bound");
  }

  const idleExpiresAt = new Date(
    Math.min(
      now.getTime() + idleTtlSeconds * 1000,
      absoluteExpiry,
    ),
  ).toISOString();

  return dependencies.store.touch(
    record.sessionId,
    record.version,
    now.toISOString(),
    idleExpiresAt,
  );
}

export async function revokeBffSession(
  handle: string | null | undefined,
  reason: BffSessionRevocationReason,
  dependencies: BffSessionDependencies,
): Promise<boolean> {
  const record = await resolveBffSession(handle, dependencies);
  if (!record) return false;

  return dependencies.store.revoke(
    record.sessionId,
    reason,
    getNow(dependencies).toISOString(),
  );
}
