import { readBffSessionCookie } from "@/lib/server/bff/session-cookie";
import type {
  BffRefreshClaimResult,
  BffSessionRecord,
  BffSessionStore,
} from "@/lib/server/bff/session-contract";
import {
  createBffSessionForResponse,
  resolveBffSessionFromRequest,
  revokeBffSessionFromRequest,
} from "@/lib/server/bff/session-route-boundary";
import type {
  BffRouteRequest,
  BffRouteResponse,
} from "@/lib/server/bff/session-route-boundary";
import type {
  BffDispatchAdmissionDependencies,
  BffDispatchAdmissionStore,
} from "@/lib/server/bff/dispatch-admission";
import {
  dispatchWithBffSession,
  type BffDispatchAdmissionReceipt,
} from "@/lib/server/bff/dispatch-admission";
import {
  claimBffSessionRefresh,
  readBffCredentialPayload,
  releaseBffSessionRefresh,
  replaceBffCredentialPayload,
  touchBffSession,
  type CreateBffSessionInput,
} from "@/lib/server/bff/session-service";

/**
 * Explicit per-runtime dependency bundle. Construct this at the server
 * composition root after concrete adapters and secret material are available.
 * Never store it on globalThis or fall back to process-local state.
 */
export type BffRuntimeDependencies = Omit<
  BffDispatchAdmissionDependencies,
  "admissionStore"
> & {
  /**
   * One concrete adapter must implement both interfaces so admission and
   * revocation can serialize against the same durable session record.
   */
  store: BffSessionStore & BffDispatchAdmissionStore;
};

export type BffRuntime = {
  createSession(
    input: CreateBffSessionInput,
    response: BffRouteResponse,
  ): Promise<{ sessionId: string; absoluteExpiresAt: string }>;
  resolveSession(request: BffRouteRequest): Promise<BffSessionRecord | null>;
  touchSession(request: BffRouteRequest): Promise<boolean>;
  readCredentials(request: BffRouteRequest): Promise<Uint8Array | null>;
  claimRefresh(
    request: BffRouteRequest,
    expectedVersion: number,
    attemptId: string,
  ): Promise<BffRefreshClaimResult | null>;
  releaseRefresh(
    request: BffRouteRequest,
    expectedVersion: number,
    attemptId: string,
  ): Promise<boolean>;
  replaceCredentials(
    request: BffRouteRequest,
    attemptId: string,
    credentialPayload: Uint8Array,
  ): Promise<boolean>;
  revokeSession(
    request: BffRouteRequest,
    response: BffRouteResponse,
    reason?: BffSessionRevocationReason,
  ): Promise<boolean>;
  dispatch<T>(
    handle: string | null | undefined,
    dispatch: (input: {
      credentialPayload: Uint8Array;
      admission: BffDispatchAdmissionReceipt;
    }) => Promise<T>,
  ): Promise<{ admission: BffDispatchAdmissionReceipt; result: T } | null>;
};

/**
 * Build a request-scoped composition facade from explicitly supplied
 * dependencies. This does not discover providers, read environment variables,
 * create adapters, cache credentials, or enable BFF routes.
 */
export function createBffRuntime(
  dependencies: BffRuntimeDependencies,
): BffRuntime {
  if (
    !dependencies ||
    !dependencies.store ||
    !dependencies.protector ||
    !(dependencies.lookupKey instanceof Uint8Array) ||
    dependencies.lookupKey.byteLength < 32 ||
    typeof dependencies.store.admitDispatch !== "function" ||
    typeof dependencies.store.claimRefresh !== "function" ||
    typeof dependencies.store.releaseRefresh !== "function"
  ) {
    throw new Error("BFF runtime dependencies are incomplete");
  }

  const dispatchDependencies: BffDispatchAdmissionDependencies = {
    ...dependencies,
    admissionStore: dependencies.store,
  };

  const runtime: BffRuntime = {
    createSession: (input, response) =>
      createBffSessionForResponse(input, dependencies, response),
    resolveSession: (request) =>
      resolveBffSessionFromRequest(request, dependencies),
    touchSession: (request) =>
      touchBffSession(readBffSessionCookie(request), dependencies),
    readCredentials: (request) =>
      readBffCredentialPayload(readBffSessionCookie(request), dependencies),
    claimRefresh: (request, expectedVersion, attemptId) =>
      claimBffSessionRefresh(
        readBffSessionCookie(request),
        expectedVersion,
        attemptId,
        dependencies,
      ),
    releaseRefresh: (request, expectedVersion, attemptId) =>
      releaseBffSessionRefresh(
        readBffSessionCookie(request),
        expectedVersion,
        attemptId,
        dependencies,
      ),
    replaceCredentials: (request, attemptId, credentialPayload) =>
      replaceBffCredentialPayload(
        readBffSessionCookie(request),
        attemptId,
        credentialPayload,
        dependencies,
      ),
    revokeSession: (request, response, reason) =>
      revokeBffSessionFromRequest(request, response, dependencies, reason),
    dispatch: (handle, dispatch) =>
      dispatchWithBffSession(handle, dispatchDependencies, dispatch),
  };
  return Object.freeze(runtime);
}
