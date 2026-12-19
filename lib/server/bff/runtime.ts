import type { BffSessionRecord } from "@/lib/server/bff/session-contract";
import {
  createBffSessionForResponse,
  resolveBffSessionFromRequest,
  revokeBffSessionFromRequest,
} from "@/lib/server/bff/session-route-boundary";
import type {
  BffRouteRequest,
  BffRouteResponse,
} from "@/lib/server/bff/session-route-boundary";
import type { BffDispatchAdmissionDependencies } from "@/lib/server/bff/dispatch-admission";
import {
  dispatchWithBffSession,
  type BffDispatchAdmissionReceipt,
} from "@/lib/server/bff/dispatch-admission";
import type { CreateBffSessionInput } from "@/lib/server/bff/session-service";

/**
 * Explicit per-runtime dependency bundle. Construct this at the server
 * composition root after concrete adapters and secret material are available.
 * Never store it on globalThis or fall back to process-local state.
 */
export type BffRuntimeDependencies = BffDispatchAdmissionDependencies;

export type BffRuntime = {
  createSession(
    input: CreateBffSessionInput,
    response: BffRouteResponse,
  ): Promise<{ sessionId: string; absoluteExpiresAt: string }>;
  resolveSession(request: BffRouteRequest): Promise<BffSessionRecord | null>;
  revokeSession(
    request: BffRouteRequest,
    response: BffRouteResponse,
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
    !dependencies.admissionStore
  ) {
    throw new Error("BFF runtime dependencies are incomplete");
  }

  const runtime: BffRuntime = {
    createSession: (input, response) =>
      createBffSessionForResponse(input, dependencies, response),
    resolveSession: (request) =>
      resolveBffSessionFromRequest(request, dependencies),
    revokeSession: (request, response) =>
      revokeBffSessionFromRequest(request, response, dependencies),
    dispatch: (handle, dispatch) =>
      dispatchWithBffSession(handle, dependencies, dispatch),
  };
  return Object.freeze(runtime);
}
