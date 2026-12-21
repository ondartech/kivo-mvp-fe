import type {
  BffCredentialEnvelope,
  BffRefreshClaimResult,
  BffSessionRecord,
  BffSessionStore,
  CreateBffSession,
  ReplaceBffCredentials,
} from "@/lib/server/bff/session-contract";
import type { BffSessionRevocationReason } from "@/lib/server/bff/session-service";
import type { BffDispatchAdmissionStore } from "@/lib/server/bff/dispatch-admission";

export type BffSessionWorkloadRole =
  | "bff.session.create"
  | "bff.session.lookup"
  | "bff.session.credentials.replace"
  | "bff.session.touch"
  | "bff.session.revoke"
  | "bff.session.dispatch.admit"
  | "bff.session.refresh.claim"
  | "bff.session.refresh.release"
  | "auth.refresh.for_bff";

/**
 * The platform-specific issuer is deliberately injected. Its implementation
 * must mint a short-lived signed JWT for the configured Core workload issuer,
 * audience and subject, with only the requested role. No shared secret or
 * tenant access token is accepted by this adapter.
 */
export interface BffWorkloadTokenProvider {
  issueAccessToken(role: BffSessionWorkloadRole): Promise<string>;
}

export class BffCoreSessionClientError extends Error {
  constructor() {
    super("Core BFF session service is temporarily unavailable");
    this.name = "BffCoreSessionClientError";
  }
}

type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

type ClientOptions = {
  baseUrl: string;
  tokenProvider: BffWorkloadTokenProvider;
  fetch?: FetchLike;
  timeoutMs?: number;
};

const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const REVOCATION_REASONS = new Set<BffSessionRevocationReason>([
  "logout",
  "refresh_outcome_ambiguous",
  "credential_store_outcome_ambiguous",
  "security_response",
]);

function validateBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BffCoreSessionClientError();
  }
  const localHttp =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (
    (url.protocol !== "https:" && !localHttp) ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    throw new BffCoreSessionClientError();
  }
  url.pathname = "";
  return url;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBoundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

function isTimestamp(value: unknown): value is string {
  return isBoundedString(value, 1, 64) && Number.isFinite(Date.parse(value));
}

function parseEnvelope(value: unknown): BffCredentialEnvelope {
  if (
    !isObject(value) ||
    value.version !== 1 ||
    !isBoundedString(value.key_id, 1, 128) ||
    !isBoundedString(value.algorithm, 1, 64) ||
    !isBoundedString(value.ciphertext, 16, 65536)
  ) {
    throw new BffCoreSessionClientError();
  }
  return {
    version: 1,
    keyId: value.key_id,
    algorithm: value.algorithm,
    ciphertext: value.ciphertext,
  };
}

function toEnvelope(value: BffCredentialEnvelope): Record<string, unknown> {
  if (
    !value ||
    value.version !== 1 ||
    !isBoundedString(value.keyId, 1, 128) ||
    !isBoundedString(value.algorithm, 1, 64) ||
    !isBoundedString(value.ciphertext, 16, 65536)
  ) {
    throw new BffCoreSessionClientError();
  }
  return {
    version: 1,
    key_id: value.keyId,
    algorithm: value.algorithm,
    ciphertext: value.ciphertext,
  };
}

function parseRefreshClaim(
  value: unknown,
  input: { sessionId: string; attemptId: string; expectedVersion: number },
): BffRefreshClaimResult {
  if (
    !isObject(value) ||
    value.session_id !== input.sessionId ||
    value.attempt_id !== input.attemptId ||
    value.expected_version !== input.expectedVersion ||
    !["ACQUIRED", "IN_PROGRESS", "STALE", "OUTCOME_UNKNOWN"].includes(
      String(value.status),
    ) ||
    !(
      value.lease_expires_at === null ||
      isTimestamp(value.lease_expires_at)
    )
  ) {
    throw new BffCoreSessionClientError();
  }
  const status = value.status as BffRefreshClaimResult["status"];
  const leaseExpiresAt = value.lease_expires_at as string | null;
  if (
    (status === "ACQUIRED" || status === "IN_PROGRESS") !==
    (leaseExpiresAt !== null)
  ) {
    throw new BffCoreSessionClientError();
  }
  return { status, leaseExpiresAt };
}

function parseRecord(value: unknown): BffSessionRecord {
  if (
    !isObject(value) ||
    !isBoundedString(value.session_id, 36, 36) ||
    !UUID_PATTERN.test(value.session_id) ||
    !isBoundedString(value.handle_digest, 64, 64) ||
    !DIGEST_PATTERN.test(value.handle_digest) ||
    !isTimestamp(value.created_at) ||
    !isTimestamp(value.last_activity_at) ||
    !isTimestamp(value.idle_expires_at) ||
    !isTimestamp(value.absolute_expires_at) ||
    !Number.isSafeInteger(value.version) ||
    (value.version as number) < 1 ||
    !(value.revoked_at === null || isTimestamp(value.revoked_at)) ||
    !(value.revocation_reason === null || isBoundedString(value.revocation_reason, 1, 64)) ||
    (value.revoked_at === null) !== (value.revocation_reason === null)
  ) {
    throw new BffCoreSessionClientError();
  }
  const createdAt = Date.parse(value.created_at);
  const lastActivityAt = Date.parse(value.last_activity_at);
  const idleExpiresAt = Date.parse(value.idle_expires_at);
  const absoluteExpiresAt = Date.parse(value.absolute_expires_at);
  if (
    lastActivityAt < createdAt ||
    idleExpiresAt <= lastActivityAt ||
    idleExpiresAt > absoluteExpiresAt
  ) {
    throw new BffCoreSessionClientError();
  }
  return {
    sessionId: value.session_id,
    handleDigest: value.handle_digest,
    credentialEnvelope: parseEnvelope(value.credential_envelope),
    createdAt: value.created_at,
    lastActivityAt: value.last_activity_at,
    idleExpiresAt: value.idle_expires_at,
    absoluteExpiresAt: value.absolute_expires_at,
    version: value.version as number,
    revokedAt: value.revoked_at as string | null,
    revocationReason: value.revocation_reason as string | null,
  };
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && (
    !/^\d+$/.test(declaredLength) ||
    !Number.isSafeInteger(Number(declaredLength)) ||
    Number(declaredLength) > MAX_RESPONSE_BYTES
  )) {
    throw new BffCoreSessionClientError();
  }
  if (!response.body) throw new BffCoreSessionClientError();

  const chunks: Uint8Array[] = [];
  let bytes: Uint8Array | null = null;
  let total = 0;
  try {
    const reader = response.body.getReader();
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        try { await reader.cancel(); } catch { /* bounded response failure */ }
        throw new BffCoreSessionClientError();
      }
      chunks.push(part.value);
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new BffCoreSessionClientError();
  } finally {
    bytes?.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

export function createBffCoreSessionClient(
  options: ClientOptions,
): BffSessionStore & BffDispatchAdmissionStore {
  if (
    !options ||
    !options.tokenProvider ||
    typeof options.tokenProvider.issueAccessToken !== "function"
  ) {
    throw new BffCoreSessionClientError();
  }
  const baseUrl = validateBaseUrl(options.baseUrl);
  const requestFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000) {
    throw new BffCoreSessionClientError();
  }

  async function request(
    role: BffSessionWorkloadRole,
    path: string,
    method: "POST" | "PUT",
    body: Record<string, unknown>,
    acceptedStatuses: readonly number[] = [200],
  ): Promise<{ status: number; payload?: unknown }> {
    let token: string;
    try {
      token = await options.tokenProvider.issueAccessToken(role);
    } catch {
      throw new BffCoreSessionClientError();
    }
    if (!isBoundedString(token, 1, 16_384)) throw new BffCoreSessionClientError();

    const requestBody = Buffer.from(JSON.stringify(body), "utf8");
    let response: Response;
    try {
      response = await requestFetch(new URL(path, baseUrl), {
        method,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: requestBody,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      requestBody.fill(0);
      throw new BffCoreSessionClientError();
    }
    requestBody.fill(0);

    if (!acceptedStatuses.includes(response.status)) {
      try {
        await response.body?.cancel();
      } catch {
        // The generic Core error remains the only caller-visible outcome.
      }
      throw new BffCoreSessionClientError();
    }
    if (response.status === 404 || response.status === 409) {
      return { status: response.status };
    }
    return {
      status: response.status,
      payload: await readBoundedJson(response),
    };
  }

  return Object.freeze({
    async create(input: CreateBffSession): Promise<BffSessionRecord> {
      const result = await request(
        "bff.session.create",
        "/api/v1/bff/sessions",
        "POST",
        {
          session_id: input.sessionId,
          handle_digest: input.handleDigest,
          credential_envelope: toEnvelope(input.credentialEnvelope),
          absolute_expires_at: input.absoluteExpiresAt,
        },
        [201],
      );
      const record = parseRecord(result.payload);
      if (
        record.sessionId !== input.sessionId ||
        record.handleDigest !== input.handleDigest ||
        record.version !== 1 ||
        record.revokedAt !== null
      ) {
        throw new BffCoreSessionClientError();
      }
      return record;
    },

    async findActiveByDigest(handleDigest: string): Promise<BffSessionRecord | null> {
      if (!DIGEST_PATTERN.test(handleDigest)) return null;
      const result = await request(
        "bff.session.lookup",
        "/api/v1/bff/sessions/lookup",
        "POST",
        { handle_digest: handleDigest },
        [200, 404],
      );
      return result.status === 404 ? null : parseRecord(result.payload);
    },

    async replaceCredentials(input: ReplaceBffCredentials): Promise<boolean> {
      if (
        !UUID_PATTERN.test(input.sessionId) ||
        !UUID_PATTERN.test(input.refreshAttemptId) ||
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < 1
      ) {
        return false;
      }
      const result = await request(
        "bff.session.credentials.replace",
        `/api/v1/bff/sessions/${encodeURIComponent(input.sessionId)}/credentials`,
        "PUT",
        {
          expected_version: input.expectedVersion,
          refresh_attempt_id: input.refreshAttemptId,
          credential_envelope: toEnvelope(input.credentialEnvelope),
        },
        [200, 409],
      );
      if (result.status === 409) return false;
      if (!isObject(result.payload)) throw new BffCoreSessionClientError();
      return (
        result.payload.session_id === input.sessionId &&
        result.payload.version === input.expectedVersion + 1 &&
        isTimestamp(result.payload.idle_expires_at) &&
        isTimestamp(result.payload.absolute_expires_at)
      );
    },

    async claimRefresh(
      sessionId: string,
      expectedVersion: number,
      attemptId: string,
    ): Promise<BffRefreshClaimResult> {
      if (
        !UUID_PATTERN.test(sessionId) ||
        !UUID_PATTERN.test(attemptId) ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1
      ) {
        return { status: "STALE", leaseExpiresAt: null };
      }
      const result = await request(
        "bff.session.refresh.claim",
        `/api/v1/bff/sessions/${encodeURIComponent(sessionId)}/refresh-claims`,
        "POST",
        { expected_version: expectedVersion, attempt_id: attemptId },
      );
      return parseRefreshClaim(result.payload, {
        sessionId,
        attemptId,
        expectedVersion,
      });
    },

    async releaseRefresh(
      sessionId: string,
      expectedVersion: number,
      attemptId: string,
    ): Promise<boolean> {
      if (
        !UUID_PATTERN.test(sessionId) ||
        !UUID_PATTERN.test(attemptId) ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1
      ) {
        return false;
      }
      const result = await request(
        "bff.session.refresh.release",
        `/api/v1/bff/sessions/${encodeURIComponent(sessionId)}/refresh-claims/release`,
        "POST",
        { expected_version: expectedVersion, attempt_id: attemptId },
      );
      if (
        !isObject(result.payload) ||
        result.payload.session_id !== sessionId ||
        result.payload.attempt_id !== attemptId ||
        typeof result.payload.released !== "boolean"
      ) {
        throw new BffCoreSessionClientError();
      }
      return result.payload.released;
    },

    async touch(
      sessionId: string,
      expectedVersion: number,
      idleTtlSeconds: number,
    ): Promise<boolean> {
      if (
        !UUID_PATTERN.test(sessionId) ||
        !Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1 ||
        !Number.isSafeInteger(idleTtlSeconds) ||
        idleTtlSeconds !== 604_800
      ) {
        return false;
      }
      const result = await request(
        "bff.session.touch",
        `/api/v1/bff/sessions/${encodeURIComponent(sessionId)}/touch`,
        "POST",
        { expected_version: expectedVersion },
        [200, 409],
      );
      if (result.status === 409) return false;
      if (!isObject(result.payload)) throw new BffCoreSessionClientError();
      return (
        result.payload.session_id === sessionId &&
        result.payload.version === expectedVersion &&
        isTimestamp(result.payload.idle_expires_at) &&
        isTimestamp(result.payload.absolute_expires_at)
      );
    },

    async revoke(sessionId: string, reason: string): Promise<boolean> {
      if (
        !UUID_PATTERN.test(sessionId) ||
        !REVOCATION_REASONS.has(reason as BffSessionRevocationReason)
      ) return false;
      const result = await request(
        "bff.session.revoke",
        `/api/v1/bff/sessions/${encodeURIComponent(sessionId)}/revoke`,
        "POST",
        { reason },
        [200, 404],
      );
      if (result.status === 404) return false;
      if (
        !isObject(result.payload) ||
        result.payload.session_id !== sessionId ||
        result.payload.revoked !== true ||
        !isTimestamp(result.payload.revoked_at)
      ) {
        throw new BffCoreSessionClientError();
      }
      return true;
    },

    async admitDispatch(input: {
      sessionId: string;
      expectedCredentialVersion: number;
      dispatchId: string;
    }): Promise<boolean> {
      if (
        !UUID_PATTERN.test(input.sessionId) ||
        !UUID_PATTERN.test(input.dispatchId) ||
        !Number.isSafeInteger(input.expectedCredentialVersion) ||
        input.expectedCredentialVersion < 1
      ) {
        return false;
      }
      const result = await request(
        "bff.session.dispatch.admit",
        `/api/v1/bff/sessions/${encodeURIComponent(input.sessionId)}/dispatch-admissions`,
        "POST",
        {
          dispatch_id: input.dispatchId,
          expected_version: input.expectedCredentialVersion,
        },
        [200, 409],
      );
      if (result.status === 409) return false;
      if (
        !isObject(result.payload) ||
        result.payload.dispatch_id !== input.dispatchId ||
        result.payload.session_id !== input.sessionId ||
        result.payload.admitted !== true ||
        result.payload.credential_version !== input.expectedCredentialVersion ||
        result.payload.replayed !== false
      ) {
        // A replayed admission must not initiate a second downstream dispatch.
        return false;
      }
      return true;
    },
  });
}
