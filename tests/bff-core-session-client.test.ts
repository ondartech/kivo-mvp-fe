import { describe, expect, it, vi } from "vitest";

import {
  BffCoreSessionClientError,
  createBffCoreSessionClient,
} from "@/lib/server/bff/bff-core-session-client";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const DISPATCH_ID = "22222222-2222-4222-8222-222222222222";
const ATTEMPT_ID = "33333333-3333-4333-8333-333333333333";
const DIGEST = "d".repeat(64);
const ENVELOPE = {
  version: 1 as const,
  keyId: "credential-key-v1",
  algorithm: "AES-256-GCM",
  ciphertext: "C".repeat(32),
};
const NOW = "2026-12-20T10:00:00.000Z";
const IDLE = "2026-12-27T10:00:00.000Z";

function record(overrides: Record<string, unknown> = {}) {
  return {
    session_id: SESSION_ID,
    handle_digest: DIGEST,
    credential_envelope: {
      version: 1,
      key_id: ENVELOPE.keyId,
      algorithm: ENVELOPE.algorithm,
      ciphertext: ENVELOPE.ciphertext,
    },
    created_at: NOW,
    last_activity_at: NOW,
    idle_expires_at: IDLE,
    absolute_expires_at: IDLE,
    version: 1,
    revoked_at: null,
    revocation_reason: null,
    ...overrides,
  };
}

function response(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeClient(fetchImpl: (input: URL, init: RequestInit) => Promise<Response>) {
  const issueAccessToken = vi.fn(async () => "signed-workload-jwt");
  const client = createBffCoreSessionClient({
    baseUrl: "https://api.getondar.com",
    tokenProvider: { issueAccessToken },
    fetch: async (input, init) => fetchImpl(input, {
      ...init,
      body: init.body instanceof Uint8Array ? Buffer.from(init.body) : init.body,
    }),
  });
  return { client, issueAccessToken };
}

describe("Core BFF session HTTP client", () => {
  it(
    "creates a session with the endpoint-specific role and strict transport settings",
    async () => {
    const fetchImpl = vi.fn(async (_url: URL, _init: RequestInit) => response(record(), 201));
    const { client, issueAccessToken } = makeClient(fetchImpl);

    const created = await client.create({
      sessionId: SESSION_ID,
      handleDigest: DIGEST,
      credentialEnvelope: ENVELOPE,
      absoluteExpiresAt: IDLE,
      idleTtlSeconds: 604800,
    });

    expect(created.sessionId).toBe(SESSION_ID);
    expect(issueAccessToken).toHaveBeenCalledWith("bff.session.create");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url.toString()).toBe("https://api.getondar.com/api/v1/bff/sessions");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer signed-workload-jwt");
    expect(JSON.parse(String(init.body))).toEqual({
      session_id: SESSION_ID,
      handle_digest: DIGEST,
      credential_envelope: {
        version: 1,
        key_id: ENVELOPE.keyId,
        algorithm: ENVELOPE.algorithm,
        ciphertext: ENVELOPE.ciphertext,
      },
      absolute_expires_at: IDLE,
    });
  });

  it("maps an authoritative lookup 404 to null", async () => {
    const { client } = makeClient(async () => new Response(null, { status: 404 }));

    await expect(client.findActiveByDigest(DIGEST)).resolves.toBeNull();
  });

  it("maps credential CAS conflict to false and uses the expected role", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 409 }));
    const { client, issueAccessToken } = makeClient(fetchImpl);

    await expect(client.replaceCredentials({
      sessionId: SESSION_ID,
      expectedVersion: 1,
      refreshAttemptId: ATTEMPT_ID,
      credentialEnvelope: ENVELOPE,
    })).resolves.toBe(false);

    expect(issueAccessToken).toHaveBeenCalledWith("bff.session.credentials.replace");
    const [, init] = fetchImpl.mock.calls[0];
    expect(JSON.parse(String(init.body))).toEqual({
      expected_version: 1,
      refresh_attempt_id: ATTEMPT_ID,
      credential_envelope: {
        version: 1,
        key_id: ENVELOPE.keyId,
        algorithm: ENVELOPE.algorithm,
        ciphertext: ENVELOPE.ciphertext,
      },
    });
  });

  it("claims a single refresh lease with the dedicated endpoint role", async () => {
    const leaseExpiresAt = "2026-12-20T10:00:30.000Z";
    const fetchImpl = vi.fn(async () => response({
      session_id: SESSION_ID,
      attempt_id: ATTEMPT_ID,
      expected_version: 1,
      status: "ACQUIRED",
      lease_expires_at: leaseExpiresAt,
    }));
    const { client, issueAccessToken } = makeClient(fetchImpl);

    await expect(client.claimRefresh(SESSION_ID, 1, ATTEMPT_ID)).resolves.toEqual({
      status: "ACQUIRED",
      leaseExpiresAt,
    });

    expect(issueAccessToken).toHaveBeenCalledWith("bff.session.refresh.claim");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url.toString()).toBe(
      `https://api.getondar.com/api/v1/bff/sessions/${SESSION_ID}/refresh-claims`,
    );
    expect(JSON.parse(String(init.body))).toEqual({
      expected_version: 1,
      attempt_id: ATTEMPT_ID,
    });
  });

  it("releases only a matching refresh lease", async () => {
    const fetchImpl = vi.fn(async () => response({
      session_id: SESSION_ID,
      attempt_id: ATTEMPT_ID,
      released: true,
    }));
    const { client, issueAccessToken } = makeClient(fetchImpl);

    await expect(client.releaseRefresh(SESSION_ID, 1, ATTEMPT_ID)).resolves.toBe(true);
    expect(issueAccessToken).toHaveBeenCalledWith("bff.session.refresh.release");
    expect(fetchImpl.mock.calls[0][0].toString()).toBe(
      `https://api.getondar.com/api/v1/bff/sessions/${SESSION_ID}/refresh-claims/release`,
    );
  });

  it("requires the locked seven-day idle lifetime and validates touch receipts", async () => {
    const fetchImpl = vi.fn(async () => response({
      session_id: SESSION_ID,
      version: 1,
      idle_expires_at: IDLE,
      absolute_expires_at: IDLE,
    }));
    const { client } = makeClient(fetchImpl);

    await expect(client.touch(SESSION_ID, 1, 86400)).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(client.touch(SESSION_ID, 1, 604800)).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("accepts only the bounded BFF revocation reasons", async () => {
    const fetchImpl = vi.fn(async () => response({
      session_id: SESSION_ID,
      revoked: true,
      revoked_at: NOW,
    }));
    const { client } = makeClient(fetchImpl);

    await expect(client.revoke(SESSION_ID, "logout")).resolves.toBe(true);
    await expect(client.revoke(SESSION_ID, "refresh_outcome_ambiguous")).resolves.toBe(true);
    await expect(client.revoke(SESSION_ID, "credential_store_outcome_ambiguous")).resolves.toBe(true);
    await expect(client.revoke(SESSION_ID, "arbitrary-reason")).resolves.toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not treat a replayed dispatch receipt as permission for a second dispatch", async () => {
    const fetchImpl = vi.fn(async () => response({
      dispatch_id: DISPATCH_ID,
      session_id: SESSION_ID,
      admitted: true,
      admitted_at: NOW,
      credential_version: 1,
      replayed: true,
    }));
    const { client, issueAccessToken } = makeClient(fetchImpl);

    await expect(client.admitDispatch({
      sessionId: SESSION_ID,
      expectedCredentialVersion: 1,
      dispatchId: DISPATCH_ID,
    })).resolves.toBe(false);

    expect(issueAccessToken).toHaveBeenCalledWith("bff.session.dispatch.admit");
  });

  it("rejects malformed records and non-HTTPS Core origins", async () => {
    const malformed = makeClient(async () => response(record({ version: 0 })));
    await expect(malformed.client.findActiveByDigest(DIGEST)).rejects.toBeInstanceOf(
      BffCoreSessionClientError,
    );

    expect(() => createBffCoreSessionClient({
      baseUrl: "http://api.getondar.com",
      tokenProvider: { issueAccessToken: async () => "token" },
    })).toThrow(BffCoreSessionClientError);
  });

  it("rejects oversized response bodies and workload token-provider failures", async () => {
    const oversized = makeClient(async () => new Response("x".repeat(70_000), { status: 200 }));
    await expect(oversized.client.findActiveByDigest(DIGEST)).rejects.toBeInstanceOf(
      BffCoreSessionClientError,
    );

    const unavailable = createBffCoreSessionClient({
      baseUrl: "https://api.getondar.com",
      tokenProvider: { issueAccessToken: async () => { throw new Error("private"); } },
      fetch: vi.fn(),
    });
    await expect(unavailable.findActiveByDigest(DIGEST)).rejects.toBeInstanceOf(
      BffCoreSessionClientError,
    );
  });
});
