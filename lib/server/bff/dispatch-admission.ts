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

export type AdmittedBffDispatch = {
  dispatchId: string;
  sessionId: string;
  credentialVersion: number;
  credentialPayload: Uint8Array;
};

/**
 * Resolve and decrypt credentials, then perform the final durable admission
 * immediately before the caller initiates its downstream network dispatch.
 * A successful return is an admission receipt, not proof that the network
 * request was sent or completed.
 */
export async function admitBffDispatch(
  handle: string | null | undefined,
  dependencies: BffDispatchAdmissionDependencies,
): Promise<AdmittedBffDispatch | null> {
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
    throw new BffSessionStoreUnavailableError();
  }

  if (!admitted) return null;

  return {
    dispatchId,
    sessionId: record.sessionId,
    credentialVersion: record.version,
    credentialPayload,
  };
}
