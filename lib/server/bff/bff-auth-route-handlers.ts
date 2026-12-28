import { randomUUID } from "node:crypto";

import {
  BFF_CSRF_COOKIE_NAME,
  bffCsrfClearCookieHeader,
  verifyBffCsrfToken,
} from "@/lib/server/bff/csrf-protection";
import {
  BffCoreRefreshError,
  type BffCoreAuthClient,
} from "@/lib/server/bff/bff-core-auth-client";
import { parseBffCredentialPayload, serializeBffCredentialPayload } from "@/lib/server/bff/credential-payload";
import { BFF_SESSION_COOKIE_NAME } from "@/lib/server/bff/session-contract";
import type { BffRuntime } from "@/lib/server/bff/runtime";
import type { BffOAuthCoreClient } from "@/lib/server/bff/oauth-flow";
import type {
  BffRouteRequest,
  BffRouteResponse,
} from "@/lib/server/bff/session-route-boundary";
import {
  BffCredentialReadError,
  type BffSessionRevocationReason,
} from "@/lib/server/bff/session-service";

type CookieWrite = {
  name: string;
  value: string;
  options: {
    httpOnly: true;
    secure: true;
    sameSite: "lax";
    path: "/";
    maxAge: number;
  };
};

type AuthRouteAdapters = {
  request: BffRouteRequest;
  response: BffRouteResponse;
  cookieValue(name: string): string | null;
  commit(status: number, body?: unknown, headers?: HeadersInit, clearCsrf?: boolean): Response;
};

type HandlerOptions = {
  sessions: BffRuntime;
  core: BffCoreAuthClient;
  oauth: Pick<BffOAuthCoreClient, "logout">;
  allowedOrigins: readonly string[];
  csrfKey: Uint8Array;
  now?: () => number;
};

const NO_STORE = "no-store, no-cache, must-revalidate, max-age=0";
const MAX_COOKIE_HEADER_BYTES = 16 * 1024;

function parseCookies(header: string | null): Map<string, string | undefined> {
  const values = new Map<string, string | undefined>();
  if (!header || header.length > MAX_COOKIE_HEADER_BYTES) return values;
  for (const segment of header.split(";")) {
    const separator = segment.indexOf("=");
    if (separator <= 0) continue;
    const name = segment.slice(0, separator).trim();
    const value = segment.slice(separator + 1).trim();
    if (!name || name.length > 192) continue;
    if (values.has(name)) values.set(name, undefined);
    else values.set(name, value.length <= 4096 ? value : undefined);
  }
  return values;
}

function createAdapters(request: Request): AuthRouteAdapters {
  const values = parseCookies(request.headers.get("cookie"));
  const writes: CookieWrite[] = [];
  const requestAdapter: BffRouteRequest = {
    cookies: {
      get: (name) => {
        const value = values.get(name);
        return value === undefined ? undefined : { value };
      },
    },
  };
  const responseAdapter: BffRouteResponse = {
    cookies: {
      set: (name, value, options) => {
        writes.push({ name, value, options });
      },
    },
  };

  return {
    request: requestAdapter,
    response: responseAdapter,
    cookieValue: (name) => values.get(name) ?? null,
    commit: (status, body, extra, clearCsrf = false) => {
      const headers = new Headers(extra);
      headers.set("Cache-Control", NO_STORE);
      headers.set("Pragma", "no-cache");
      headers.set("Expires", "0");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("X-Content-Type-Options", "nosniff");
      if (body !== undefined) {
        headers.set("Content-Type", "application/json; charset=utf-8");
      }
      for (const write of writes) {
        headers.append(
          "Set-Cookie",
          [
            `${write.name}=${write.value}`,
            `Path=${write.options.path}`,
            `Max-Age=${write.options.maxAge}`,
            "SameSite=Lax",
            "Secure",
            ...(write.options.httpOnly ? ["HttpOnly"] : []),
          ].join("; "),
        );
      }
      if (clearCsrf) headers.append("Set-Cookie", bffCsrfClearCookieHeader());
      return new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers,
      });
    },
  };
}

function validateOrigins(values: readonly string[]): Set<string> {
  if (!Array.isArray(values) || values.length < 1 || values.length > 16) {
    throw new Error("BFF public origin configuration is invalid");
  }
  const result = new Set<string>();
  for (const value of values) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error("BFF public origin configuration is invalid");
    }
    const localHttp =
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    if (
      (url.protocol !== "https:" && !localHttp) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.origin !== value
    ) {
      throw new Error("BFF public origin configuration is invalid");
    }
    result.add(url.origin);
  }
  if (result.size !== values.length) {
    throw new Error("BFF public origin configuration contains duplicates");
  }
  return result;
}

function sameOriginMutation(request: Request, origins: ReadonlySet<string>): boolean {
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  return (
    origin !== null &&
    origins.has(origin) &&
    (fetchSite === null || fetchSite === "same-origin")
  );
}

function jsonError(status: number, code: string, message: string, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("Cache-Control", NO_STORE);
  headers.set("Pragma", "no-cache");
  headers.set("Expires", "0");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(
    JSON.stringify({ detail: { code, message, details: {} } }),
    { status, headers },
  );
}

function csrfValid(
  request: Request,
  adapters: AuthRouteAdapters,
  sessionId: string,
  key: Uint8Array,
  now: number,
): boolean {
  return verifyBffCsrfToken(
    adapters.cookieValue(BFF_CSRF_COOKIE_NAME),
    request.headers.get("x-ondar-csrf"),
    sessionId,
    key,
    now,
  );
}

function errorResponse(status: number, code: string, message: string, retryAfter?: number): Response {
  const headers = retryAfter ? { "Retry-After": String(retryAfter) } : undefined;
  return jsonError(status, code, message, headers);
}

function parseCredentialPayload(value: Uint8Array) {
  return parseBffCredentialPayload(value);
}

export type BffAuthRouteHandlers = {
  refresh(request: Request): Promise<Response>;
  logout(request: Request): Promise<Response>;
};

/**
 * Server-side refresh and logout orchestration. Core refresh credentials and
 * user tokens never enter browser response bodies.
 */
export function createBffAuthRouteHandlers(options: HandlerOptions): BffAuthRouteHandlers {
  if (
    !options ||
    !options.sessions ||
    !options.core ||
    typeof options.core.refresh !== "function" ||
    !options.oauth ||
    typeof options.oauth.logout !== "function" ||
    !(options.csrfKey instanceof Uint8Array) ||
    options.csrfKey.byteLength < 32
  ) {
    throw new Error("BFF auth route dependencies are incomplete");
  }
  const allowedOrigins = validateOrigins(options.allowedOrigins);
  const csrfKey = Buffer.from(options.csrfKey);
  const now = options.now ?? (() => Date.now());

  async function clearSession(
    adapters: AuthRouteAdapters,
    reason: BffSessionRevocationReason,
    status: number,
    code: string,
    message: string,
  ): Promise<Response> {
    await options.sessions.revokeSession(adapters.request, adapters.response, reason);
    return adapters.commit(
      status,
      { detail: { code, message, details: {} } },
      undefined,
      true,
    );
  }

  async function refresh(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== "POST") {
      return errorResponse(405, "METHOD_NOT_ALLOWED", "Method not allowed");
    }
    if (request.body !== null) {
      return errorResponse(400, "INVALID_REQUEST", "Invalid request");
    }
    if (!sameOriginMutation(request, allowedOrigins)) {
      return errorResponse(403, "REQUEST_ORIGIN_INVALID", "Request origin is not allowed");
    }

    const adapters = createAdapters(request);
    let session;
    try {
      session = await options.sessions.resolveSession(adapters.request);
    } catch {
      return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
    }
    if (!session) {
      try {
        return await clearSession(
          adapters,
          "security_response",
          401,
          "AUTH_REQUIRED",
          "Authentication required",
        );
      } catch {
        return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
      }
    }
    if (!csrfValid(request, adapters, session.sessionId, csrfKey, now())) {
      return errorResponse(403, "CSRF_VALIDATION_FAILED", "Request verification failed");
    }

    const attemptId = randomUUID();
    let claim;
    try {
      claim = await options.sessions.claimRefresh(
        adapters.request,
        session.version,
        attemptId,
      );
    } catch {
      try {
        return await clearSession(
          adapters,
          "refresh_outcome_ambiguous",
          503,
          "AUTH_REFRESH_OUTCOME_UNKNOWN",
          "Authentication is temporarily unavailable",
        );
      } catch {
        return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
      }
    }
    if (!claim) {
      try {
        return await clearSession(
          adapters,
          "security_response",
          401,
          "AUTH_REQUIRED",
          "Authentication required",
        );
      } catch {
        return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
      }
    }
    if (claim.status === "IN_PROGRESS") {
      return errorResponse(409, "REFRESH_IN_PROGRESS", "Authentication refresh is already in progress", 1);
    }
    if (claim.status === "OUTCOME_UNKNOWN") {
      try {
        return await clearSession(
          adapters,
          "refresh_outcome_ambiguous",
          401,
          "AUTH_REQUIRED",
          "Authentication required",
        );
      } catch {
        return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
      }
    }
    if (claim.status === "STALE") {
      try {
        const current = await options.sessions.resolveSession(adapters.request);
        if (current && current.version > session.version) {
          return adapters.commit(204);
        }
        return await clearSession(
          adapters,
          "security_response",
          401,
          "AUTH_REQUIRED",
          "Authentication required",
        );
      } catch {
        return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
      }
    }

    let credentialBytes: Uint8Array | null = null;
    try {
      credentialBytes = await options.sessions.readCredentials(adapters.request);
    } catch (error) {
      if (error instanceof BffCredentialReadError) {
        try {
          return await clearSession(
            adapters,
            "security_response",
            401,
            "AUTH_REQUIRED",
            "Authentication required",
          );
        } catch {
          return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
        }
      }
      try {
        const released = await options.sessions.releaseRefresh(
          adapters.request,
          session.version,
          attemptId,
        );
        if (released) {
          return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
        }
      } catch {
        // The lease is left to expire; expiry revokes the session.
      }
      try {
        return await clearSession(
          adapters,
          "refresh_outcome_ambiguous",
          503,
          "AUTH_REFRESH_OUTCOME_UNKNOWN",
          "Authentication is temporarily unavailable",
        );
      } catch {
        return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
      }
    }
    if (!credentialBytes) {
      try {
        return await clearSession(
          adapters,
          "security_response",
          401,
          "AUTH_REQUIRED",
          "Authentication required",
        );
      } catch {
        return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
      }
    }

    let newCredentialBytes: Buffer | null = null;
    try {
      const currentCredentials = parseCredentialPayload(credentialBytes);
      if (!currentCredentials) {
        return await clearSession(
          adapters,
          "security_response",
          401,
          "AUTH_REQUIRED",
          "Authentication required",
        );
      }
      if (currentCredentials.accessTokenExpiresAt > now() + 30_000) {
        const released = await options.sessions.releaseRefresh(
          adapters.request,
          session.version,
          attemptId,
        );
        if (released) return adapters.commit(204);
        const current = await options.sessions.resolveSession(adapters.request);
        if (current && current.version > session.version) return adapters.commit(204);
        return await clearSession(
          adapters,
          "refresh_outcome_ambiguous",
          503,
          "AUTH_REFRESH_OUTCOME_UNKNOWN",
          "Authentication is temporarily unavailable",
        );
      }

      let rotated;
      try {
        rotated = await options.core.refresh(currentCredentials.refreshToken);
      } catch (error) {
        const refreshError = error instanceof BffCoreRefreshError
          ? error
          : new BffCoreRefreshError("AMBIGUOUS");
        if (refreshError.kind === "PRE_DISPATCH" || refreshError.kind === "RETRYABLE") {
          const released = await options.sessions.releaseRefresh(
            adapters.request,
            session.version,
            attemptId,
          );
          if (released) {
            if (refreshError.kind === "PRE_DISPATCH") {
              return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
            }
            return errorResponse(
              refreshError.httpStatus ?? 503,
              refreshError.httpStatus === 429 ? "RATE_LIMITED" : "AUTH_ADMISSION_UNAVAILABLE",
              "Authentication is temporarily unavailable",
              refreshError.retryAfterSeconds ?? 1,
            );
          }
          const current = await options.sessions.resolveSession(adapters.request);
          if (current && current.version > session.version) return adapters.commit(204);
        }
        return await clearSession(
          adapters,
          refreshError.kind === "INVALID" ? "security_response" : "refresh_outcome_ambiguous",
          refreshError.kind === "INVALID" ? 401 : 503,
          refreshError.kind === "INVALID" ? "AUTH_REQUIRED" : "AUTH_REFRESH_OUTCOME_UNKNOWN",
          refreshError.kind === "INVALID" ? "Authentication required" : "Authentication is temporarily unavailable",
        );
      }

      newCredentialBytes = serializeBffCredentialPayload({
        accessToken: rotated.accessToken,
        refreshToken: rotated.refreshToken,
        accessTokenExpiresAt: now() + rotated.expiresIn * 1000,
      });
      const replaced = await options.sessions.replaceCredentials(
        adapters.request,
        attemptId,
        newCredentialBytes,
      );
      if (!replaced) {
        return await clearSession(
          adapters,
          "credential_store_outcome_ambiguous",
          503,
          "AUTH_REFRESH_OUTCOME_UNKNOWN",
          "Authentication is temporarily unavailable",
        );
      }
      return adapters.commit(204);
    } catch {
      try {
        return await clearSession(
          adapters,
          "credential_store_outcome_ambiguous",
          503,
          "AUTH_REFRESH_OUTCOME_UNKNOWN",
          "Authentication is temporarily unavailable",
        );
      } catch {
        return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
      }
    } finally {
      credentialBytes.fill(0);
      newCredentialBytes?.fill(0);
    }
  }

  async function logout(request: Request): Promise<Response> {
    if (request.method.toUpperCase() !== "POST") {
      return errorResponse(405, "METHOD_NOT_ALLOWED", "Method not allowed");
    }
    if (request.body !== null) {
      return errorResponse(400, "INVALID_REQUEST", "Invalid request");
    }
    if (!sameOriginMutation(request, allowedOrigins)) {
      return errorResponse(403, "REQUEST_ORIGIN_INVALID", "Request origin is not allowed");
    }

    const adapters = createAdapters(request);
    let session;
    try {
      session = await options.sessions.resolveSession(adapters.request);
    } catch {
      return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
    }
    if (!session) {
      try {
        await options.sessions.revokeSession(adapters.request, adapters.response, "logout");
        return adapters.commit(204, undefined, undefined, true);
      } catch {
        return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
      }
    }
    if (!csrfValid(request, adapters, session.sessionId, csrfKey, now())) {
      return errorResponse(403, "CSRF_VALIDATION_FAILED", "Request verification failed");
    }

    try {
      const result = await options.sessions.dispatch(
        adapters.cookieValue(BFF_SESSION_COOKIE_NAME),
        async ({ credentialPayload }) => {
          const credentials = parseCredentialPayload(credentialPayload);
          await options.sessions.revokeSession(
            adapters.request,
            adapters.response,
            "logout",
          );
          if (credentials) {
            try {
              await options.oauth.logout({
                accessToken: credentials.accessToken,
                refreshToken: credentials.refreshToken,
              });
            } catch {
              // Durable BFF revocation is authoritative; Core cleanup is best effort.
            }
          }
          return true;
        },
      );
      if (!result) {
        await options.sessions.revokeSession(
          adapters.request,
          adapters.response,
          "logout",
        );
      }
      return adapters.commit(204, undefined, undefined, true);
    } catch {
      return errorResponse(503, "BFF_UNAVAILABLE", "Authentication is temporarily unavailable");
    }
  }

  return Object.freeze({ refresh, logout });
}
