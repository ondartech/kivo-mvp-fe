import { randomUUID } from "node:crypto";

import type { BffSessionDependencies } from "@/lib/server/bff/session-service";
import {
  BffCredentialReadError,
  BffSessionStoreUnavailableError,
  resolveBffSession,
} from "@/lib/server/bff/session-service";
import { BFF_CREDENTIAL_PROTECTION_PURPOSE } from "@/lib/server/bff/session-contract";

/**
 * A concrete adapter must serialize this operation with session revocation
 * against the same durable session row. It must check active/idle/absolute
 * expiry and credential generation using database time, then durably record
 * the admission before returning true.
 *
 * The successful commit is the admission linearization point. A revocation
 * committed afterwards does not retroactively cancel this already-admitted
 * request; callers must treat it as in-flight. If revocation commits first,
 * admission returns false. No process-local implementation is production-safe.
 */
export interface BffDispatchAdmissionStore {
  admitDispatch(input: {
    sessionId: string;
    expectedCredentialVersion: number;
    dispatchId: string;
  }): Promise<boolean>;
}

export type BffDispatchAdmissionDependencies = BffSessionDependencies & {
  admissionStore: BffDispatchAdmissionStore;
};

export type BffDispatchAdmissionReceipt = {
  dispatchId: string;
  sessionId: string;
  credentialVersion: number;
};

/**
 * Resolve and decrypt credentials, then perform the final durable admission
 * immediately before the caller initiates its downstream network dispatch.
 * A successful return is an admission receipt, not proof that the network
 * request was sent or completed.
 */
async function admitBffDispatch(
  handle: string | null | undefined,
  dependencies: BffDispatchAdmissionDependencies,
): Promise<{ receipt: BffDispatchAdmissionReceipt; credentialPayload: Uint8Array } | null> {
  const record = await resolveBffSession(handle, dependencies);
  if (!record) return null;

  let credentialPayload: Uint8Array;
  try {
    credentialPayload = await dependencies.protector.open(
      record.credentialEnvelope,
      {
        sessionId: record.sessionId,
        purpose: BFF_CREDENTIAL_PROTECTION_PURPOSE,
      },
    );
    if (
      !(credentialPayload instanceof Uint8Array) ||
      credentialPayload.byteLength === 0
    ) {
      if (credentialPayload instanceof Uint8Array) credentialPayload.fill(0);
      throw new Error("Invalid credential payload");
    }
  } catch {
    throw new BffCredentialReadError();
  }

  const dispatchId = randomUUID();
  let admitted: boolean;
  try {
    admitted = await dependencies.admissionStore.admitDispatch({
      sessionId: record.sessionId,
      expectedCredentialVersion: record.version,
      dispatchId,
    });
  } catch {
    credentialPayload.fill(0);
    throw new BffSessionStoreUnavailableError();
  }

  if (!admitted) {
    credentialPayload.fill(0);
    return null;
  }

  return {
    receipt: {
      dispatchId,
      sessionId: record.sessionId,
      credentialVersion: record.version,
    },
    credentialPayload,
  };
}

/**
 * Invoke the downstream dispatcher immediately after durable admission, without
 * returning the credential payload to an intermediate route layer. The callback
 * must initiate the network request synchronously when invoked; it must not
 * enqueue the credentials for later dispatch. Any queued retry must call this
 * boundary again and obtain a fresh admission.
 */
export async function dispatchWithBffSession<T>(
  handle: string | null | undefined,
  dependencies: BffDispatchAdmissionDependencies,
  dispatch: (input: {
    credentialPayload: Uint8Array;
    admission: BffDispatchAdmissionReceipt;
  }) => Promise<T>,
): Promise<{ admission: BffDispatchAdmissionReceipt; result: T } | null> {
  const admitted = await admitBffDispatch(handle, dependencies);
  if (!admitted) return null;

  // Deliberately no await or other asynchronous work between admission and
  // invoking the dispatcher. The callback invocation is the dispatch boundary.
  try {
    const result = await dispatch({
      credentialPayload: admitted.credentialPayload,
      admission: admitted.receipt,
    });
    return { admission: admitted.receipt, result };
  } finally {
    // Best-effort zeroization of the exact plaintext buffer owned by this
    // boundary. Dispatchers must not retain or copy credentials beyond the
    // lifetime of the downstream operation.
    admitted.credentialPayload.fill(0);
  }
}
