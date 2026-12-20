import {
  clearBffSessionCookie,
  issueBffSessionCookie,
  readBffSessionCookie,
} from "@/lib/server/bff/session-cookie";
import type { BffSessionRecord } from "@/lib/server/bff/session-contract";
import {
  createBffSession,
  resolveBffSession,
  revokeBffSession,
  type BffSessionDependencies,
  type BffSessionRevocationReason,
  type CreateBffSessionInput,
} from "@/lib/server/bff/session-service";

export type BffRouteRequest = {
  cookies: {
    get(name: string): { value: string } | undefined;
  };
};

export type BffRouteResponse = {
  cookies: {
    set(
      name: string,
      value: string,
      options: {
        httpOnly: true;
        secure: true;
        sameSite: "lax";
        path: "/";
        maxAge: number;
      },
    ): unknown;
  };
};

export class BffSessionCookieIssuanceError extends Error {
  readonly sessionInvalidationConfirmed: boolean;

  constructor(sessionInvalidationConfirmed: boolean) {
    super(
      "BFF session cookie issuance failed; the server-side session was invalidated where confirmation was available",
    );
    this.name = "BffSessionCookieIssuanceError";
    this.sessionInvalidationConfirmed = sessionInvalidationConfirmed;
  }
}

/**
 * Create and durably persist the session before attaching its browser cookie.
 * If cookie attachment fails, revoke the newly created record so an orphaned
 * session cannot remain usable without the corresponding browser response.
 */
export async function createBffSessionForResponse(
  input: CreateBffSessionInput,
  dependencies: BffSessionDependencies,
  response: BffRouteResponse,
): Promise<{ sessionId: string; absoluteExpiresAt: string }> {
  const created = await createBffSession(input, dependencies);

  try {
    issueBffSessionCookie(
      response,
      created.handle,
      created.absoluteExpiresAt,
      (dependencies.now ?? (() => new Date()))().getTime(),
    );
  } catch {
    let invalidationConfirmed = false;
    try {
      invalidationConfirmed = await dependencies.store.revoke(
        created.sessionId,
        "security_response",
      );
    } catch {
      // No provider diagnostic may escape this route boundary.
    }
    throw new BffSessionCookieIssuanceError(invalidationConfirmed);
  }

  // The raw browser handle is deliberately not returned to route code.
  return {
    sessionId: created.sessionId,
    absoluteExpiresAt: created.absoluteExpiresAt,
  };
}

/** Resolve the cookie locator to authoritative shared-store session state. */
export async function resolveBffSessionFromRequest(
  request: BffRouteRequest,
  dependencies: BffSessionDependencies,
): Promise<BffSessionRecord | null> {
  const handle = readBffSessionCookie(request);
  return resolveBffSession(handle, dependencies);
}

/**
 * Revoke before clearing. If durable revocation cannot be confirmed because
 * the store is unavailable, the exception propagates and the cookie is left
 * intact for a retry; subsequent admissions still fail closed on store outage.
 */
export async function revokeBffSessionFromRequest(
  request: BffRouteRequest,
  response: BffRouteResponse,
  dependencies: BffSessionDependencies,
  reason: BffSessionRevocationReason = "logout",
): Promise<boolean> {
  const handle = readBffSessionCookie(request);
  const revoked = handle
    ? await revokeBffSession(handle, reason, dependencies)
    : false;

  clearBffSessionCookie(response);
  return revoked;
}
