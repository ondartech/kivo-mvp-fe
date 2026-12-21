import { randomUUID } from "node:crypto";

import { BFF_SESSION_COOKIE_NAME } from "@/lib/server/bff/session-contract";
import {
  BFF_CSRF_COOKIE_NAME,
  bffCsrfClearCookieHeader,
  bffCsrfSetCookieHeader,
  createBffCsrfToken,
  verifyBffCsrfToken,
} from "@/lib/server/bff/csrf-protection";
import { resolveCoreProxyOperation } from "@/lib/server/bff/core-proxy-policy";
import type { BffRuntime } from "@/lib/server/bff/runtime";
import {
  BffCredentialReadError,
  BffSessionStoreUnavailableError,
} from "@/lib/server/bff/session-service";

type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

type CoreProxyOptions = {
  coreBaseUrl: string;
  sessions: BffRuntime;
  allowedOrigins: readonly string[];
  csrfKey: Uint8Array;
  fetch?: FetchLike;
  timeoutMs?: number;
  maxRequestBytes?: number;
  now?: () => number;
};

type CookieValues = {
  get(name: string): { value: string } | undefined;
  raw(name: string): string | null;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REQUEST_BYTES = 10 * 1024 * 1024;
const MAX_COOKIE_HEADER_BYTES = 16 * 1024;
const MAX_QUERY_BYTES = 8 * 1024;
const MAX_QUERY_CREDENTIAL_NAMES = new Set([
  "access_token",
  "refresh_token",
  "id_token",
  "authorization",
  "code_verifier",
  "client_secret",
  "api_key",
  "api-key",
  "password",
  "token",
]);
const RESPONSE_HEADERS = [
  "content-type",
  "content-disposition",
  "etag",
  "last-modified",
  "accept-ranges",
  "content-range",
  "retry-after",
  "x-request-id",
  "x-correlation-id",
] as const;
const REQUEST_HEADERS = [
  "accept",
  "accept-language",
  "if-match",
  "if-none-match",
  "range",
  "prefer",
] as const;

class RequestBodyTooLargeError extends Error {}
class RequestBodyInvalidError extends Error {}

function validateCoreBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("BFF Core proxy configuration is invalid");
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
    throw new Error("BFF Core proxy configuration is invalid");
  }
  url.pathname = "/";
  return url;
}

function validateOrigins(values: readonly string[]): Set<string> {
  if (!Array.isArray(values) || values.length < 1 || values.length > 16) {
    throw new Error("BFF public origin configuration is invalid");
  }
  const origins = new Set<string>();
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
    origins.add(url.origin);
  }
  if (origins.size !== values.length) {
    throw new Error("BFF public origin configuration contains duplicates");
  }
  return origins;
}

function parseCookies(request: Request): CookieValues {
  const header = request.headers.get("cookie") ?? "";
  const values = new Map<string, string | undefined>();
  if (header.length > MAX_COOKIE_HEADER_BYTES) {
    return { get: () => undefined, raw: () => null };
  }

  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (!name || name.length > 192) continue;
    if (values.has(name)) values.set(name, undefined);
    else values.set(name, value.length <= 4096 ? value : undefined);
  }

  return {
    get: (name) => {
      const value = values.get(name);
      return value === undefined ? undefined : { value };
    },
    raw: (name) => values.get(name) ?? null,
  };
}

function cookieRequest(cookies: CookieValues) {
  return { cookies: { get: cookies.get } };
}

function noStoreHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  headers.set("Pragma", "no-cache");
  headers.set("Expires", "0");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  return headers;
}

function jsonError(
  status: number,
  code: string,
  message: string,
  extra?: HeadersInit,
): Response {
  const headers = noStoreHeaders(extra);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(
    JSON.stringify({ detail: { code, message, details: {} } }),
    { status, headers },
  );
}

function requestOriginAllowed(
  request: Request,
  origins: ReadonlySet<string>,
  requireOrigin: boolean,
): boolean {
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;
  if (requireOrigin && !origin) return false;
  if (origin !== null && !origins.has(origin)) return false;
  return true;
}

function safeHeaderValue(value: string | null, maxLength = 256): string | null {
  if (
    value === null ||
    value.length < 1 ||
    value.length > maxLength ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return null;
  }
  return value;
}

function buildRequestHeaders(
  request: Request,
  accessToken: string,
  hasBody: boolean,
): Headers {
  const headers = new Headers();
  for (const name of REQUEST_HEADERS) {
    const value = safeHeaderValue(request.headers.get(name));
    if (value !== null) headers.set(name, value);
  }

  const requestId =
    safeHeaderValue(request.headers.get("x-request-id"), 128) ?? randomUUID();
  const correlationId =
    safeHeaderValue(request.headers.get("x-correlation-id"), 128) ?? requestId;
  headers.set("X-Request-Id", requestId);
  headers.set("X-Correlation-Id", correlationId);

  const rawIdempotencyKey = request.headers.get("idempotency-key");
  if (rawIdempotencyKey !== null) {
    const idempotencyKey = safeHeaderValue(rawIdempotencyKey, 128);
    if (idempotencyKey === null) throw new Error("Invalid idempotency key");
    headers.set("Idempotency-Key", idempotencyKey);
  }

  if (hasBody) {
    const contentType = safeHeaderValue(request.headers.get("content-type"), 256);
    if (contentType === null) throw new Error("Unsupported request content type");
    headers.set("Content-Type", contentType);
  }

  headers.set("Authorization", `Bearer ${accessToken}`);
  return headers;
}

function requestPathMatches(url: URL, pathSegments: readonly string[]): boolean {
  const prefix = "/api/bff/core/";
  if (!Array.isArray(pathSegments) || !url.pathname.startsWith(prefix)) return false;
  const rawSegments = url.pathname.slice(prefix.length).split("/");
  if (rawSegments.length !== pathSegments.length) return false;
  try {
    return rawSegments.every(
      (segment, index) => decodeURIComponent(segment) === pathSegments[index],
    );
  } catch {
    return false;
  }
}

function validateQuery(url: URL): boolean {
  if (url.search.length > MAX_QUERY_BYTES) return false;
  for (const key of url.searchParams.keys()) {
    if (MAX_QUERY_CREDENTIAL_NAMES.has(key.toLowerCase())) return false;
  }
  return true;
}

function validateDeclaredLength(request: Request, maxBytes: number): void {
  const raw = request.headers.get("content-length");
  if (raw === null) return;
  if (!/^\d+$/.test(raw)) throw new RequestBodyInvalidError();
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RequestBodyInvalidError();
  }
  if (value > maxBytes) throw new RequestBodyTooLargeError();
}

async function readBoundedRequestBody(
  request: Request,
  maxBytes: number,
): Promise<Buffer | null> {
  try {
    validateDeclaredLength(request, maxBytes);
  } catch (error) {
    try {
      await request.body?.cancel();
    } catch {
      // Preserve the request-size/format failure.
    }
    throw error;
  }
  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Preserve the request-size failure.
        }
        throw new RequestBodyTooLargeError();
      }
      chunks.push(part.value);
    }
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) throw error;
    throw new RequestBodyInvalidError();
  }

  if (total === 0) return Buffer.alloc(0);
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

function parseCredentialPayload(value: Uint8Array): {
  accessToken: string;
  accessTokenExpiresAt: number;
} | null {
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(value),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const payload = parsed as Record<string, unknown>;
    const keys = Object.keys(payload).sort();
    if (
      keys.length !== 4 ||
      keys[0] !== "access_token" ||
      keys[1] !== "access_token_expires_at" ||
      keys[2] !== "refresh_token" ||
      keys[3] !== "version" ||
      payload.version !== 1 ||
      typeof payload.access_token !== "string" ||
      payload.access_token.length < 1 ||
      payload.access_token.length > 16_384 ||
      typeof payload.refresh_token !== "string" ||
      payload.refresh_token.length < 43 ||
      payload.refresh_token.length > 512 ||
      typeof payload.access_token_expires_at !== "string"
    ) {
      return null;
    }
    const expiresAt = Date.parse(payload.access_token_expires_at);
    if (!Number.isFinite(expiresAt)) return null;
    return {
      accessToken: payload.access_token,
      accessTokenExpiresAt: expiresAt,
    };
  } catch {
    return null;
  }
}

function proxyUpstreamResponse(upstream: Response): Response {
  if (upstream.status >= 300 && upstream.status < 400) {
    void upstream.body?.cancel().catch(() => undefined);
    return jsonError(
      502,
      "CORE_PROXY_UNAVAILABLE",
      "The requested service is temporarily unavailable",
    );
  }

  const headers = noStoreHeaders();
  for (const name of RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  const body =
    upstream.status === 204 ||
    upstream.status === 205 ||
    upstream.status === 304
      ? null
      : upstream.body;
  return new Response(body, { status: upstream.status, headers });
}

function clearSessionCookies(headers: Headers): void {
  headers.append(
    "Set-Cookie",
    `${BFF_SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax; Secure; HttpOnly`,
  );
  headers.append("Set-Cookie", bffCsrfClearCookieHeader());
}

function inactiveSessionResponse(): Response {
  const headers = noStoreHeaders();
  headers.set("Content-Type", "application/json; charset=utf-8");
  clearSessionCookies(headers);
  return new Response(
    JSON.stringify({
      detail: {
        code: "AUTH_REQUIRED",
        message: "Authentication required",
        details: {},
      },
    }),
    { status: 401, headers },
  );
}

export type BffCoreProxy = {
  csrf(request: Request): Promise<Response>;
  handle(request: Request, pathSegments: readonly string[]): Promise<Response>;
};

/**
 * Server-only same-origin Core reverse proxy. It accepts only operations
 * explicitly declared with BearerAuth in generated OpenAPI, derives Core
 * credentials from the encrypted BFF session, and records durable admission
 * before initiating the upstream request.
 */
export function createBffCoreProxy(options: CoreProxyOptions): BffCoreProxy {
  if (
    !options ||
    !options.sessions ||
    !(options.csrfKey instanceof Uint8Array) ||
    options.csrfKey.byteLength < 32
  ) {
    throw new Error("BFF Core proxy dependencies are incomplete");
  }

  const coreBaseUrl = validateCoreBaseUrl(options.coreBaseUrl);
  const allowedOrigins = validateOrigins(options.allowedOrigins);
  const csrfKey = Buffer.from(options.csrfKey);
  const requestFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  const now = options.now ?? (() => Date.now());

  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1000 ||
    timeoutMs > 60_000 ||
    !Number.isSafeInteger(maxRequestBytes) ||
    maxRequestBytes < 1024 ||
    maxRequestBytes > 50 * 1024 * 1024
  ) {
    throw new Error("BFF Core proxy bounds are invalid");
  }

  async function resolveSession(request: Request) {
    const cookies = parseCookies(request);
    try {
      const record = await options.sessions.resolveSession(cookieRequest(cookies));
      return { cookies, record };
    } catch {
      throw new BffSessionStoreUnavailableError();
    }
  }

  return Object.freeze({
    async csrf(request: Request): Promise<Response> {
      if (request.method.toUpperCase() !== "GET") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed", { Allow: "GET" });
      }
      if (!requestOriginAllowed(request, allowedOrigins, false)) {
        return jsonError(403, "REQUEST_ORIGIN_INVALID", "Request origin is not allowed");
      }

      let resolved: Awaited<ReturnType<typeof resolveSession>>;
      try {
        resolved = await resolveSession(request);
      } catch {
        return jsonError(
          503,
          "SESSION_STATE_UNAVAILABLE",
          "Authentication is temporarily unavailable",
          { "Retry-After": "3" },
        );
      }
      if (!resolved.record) return inactiveSessionResponse();

      const existing = resolved.cookies.raw(BFF_CSRF_COOKIE_NAME);
      if (
        verifyBffCsrfToken(
          existing,
          existing,
          resolved.record.sessionId,
          csrfKey,
          now(),
        )
      ) {
        return new Response(null, { status: 204, headers: noStoreHeaders() });
      }

      let token: string;
      try {
        token = createBffCsrfToken(resolved.record.sessionId, csrfKey, now());
      } catch {
        return jsonError(
          503,
          "REQUEST_VERIFICATION_UNAVAILABLE",
          "Request verification is temporarily unavailable",
          { "Retry-After": "3" },
        );
      }
      const headers = noStoreHeaders();
      headers.append("Set-Cookie", bffCsrfSetCookieHeader(token));
      return new Response(null, { status: 204, headers });
    },

    async handle(request: Request, pathSegments: readonly string[]): Promise<Response> {
      const method = request.method.toUpperCase();
      const url = new URL(request.url);
      if (!requestPathMatches(url, pathSegments)) {
        return jsonError(404, "RESOURCE_NOT_FOUND", "Resource not found");
      }
      const operation = resolveCoreProxyOperation(method, pathSegments);
      if (!operation) return jsonError(404, "RESOURCE_NOT_FOUND", "Resource not found");

      if (!validateQuery(url)) {
        return jsonError(400, "INVALID_REQUEST", "Request is invalid");
      }

      const unsafe = method !== "GET";
      if (!requestOriginAllowed(request, allowedOrigins, unsafe)) {
        return jsonError(403, "REQUEST_ORIGIN_INVALID", "Request origin is not allowed");
      }

      let resolved: Awaited<ReturnType<typeof resolveSession>>;
      try {
        resolved = await resolveSession(request);
      } catch {
        return jsonError(
          503,
          "SESSION_STATE_UNAVAILABLE",
          "Authentication is temporarily unavailable",
          { "Retry-After": "3" },
        );
      }
      if (!resolved.record) return inactiveSessionResponse();

      if (unsafe) {
        const csrfHeader = request.headers.get("x-ondar-csrf");
        if (
          !verifyBffCsrfToken(
            resolved.cookies.raw(BFF_CSRF_COOKIE_NAME),
            csrfHeader,
            resolved.record.sessionId,
            csrfKey,
            now(),
          )
        ) {
          return jsonError(403, "CSRF_VALIDATION_FAILED", "Request verification failed");
        }
      }

      const hasBody = request.body !== null;
      if (hasBody) {
        const contentType = request.headers.get("content-type");
        const mediaType = contentType?.split(";", 1)[0].trim().toLowerCase() ?? "";
        if (
          !operation.contentTypes.has(mediaType) ||
          !contentType ||
          !safeHeaderValue(contentType, 256)
        ) {
          return jsonError(415, "UNSUPPORTED_MEDIA_TYPE", "Request content type is not supported");
        }
      } else if (operation.bodyRequired) {
        return jsonError(400, "REQUEST_BODY_REQUIRED", "Request body is required");
      }

      if (method === "GET" && hasBody) {
        return jsonError(400, "INVALID_REQUEST", "GET request bodies are not supported");
      }

      let body: Buffer | null;
      try {
        body = await readBoundedRequestBody(request, maxRequestBytes);
      } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
          return jsonError(413, "REQUEST_TOO_LARGE", "Request body exceeds the permitted bound");
        }
        return jsonError(400, "INVALID_REQUEST", "Request body is invalid");
      }
      if (operation.bodyRequired && (!body || body.byteLength === 0)) {
        body?.fill(0);
        return jsonError(400, "REQUEST_BODY_REQUIRED", "Request body is required");
      }

      const sessionHandle = resolved.cookies.get(BFF_SESSION_COOKIE_NAME)?.value ?? null;
      try {
        // A false touch can mean a concurrent credential-generation change.
        // Dispatch admission re-resolves and revalidates the authoritative session
        // under the shared row lock, so it—not this preliminary touch—decides access.
        await options.sessions.touchSession(cookieRequest(resolved.cookies));
      } catch {
        body?.fill(0);
        return jsonError(
          503,
          "SESSION_STATE_UNAVAILABLE",
          "Authentication is temporarily unavailable",
          { "Retry-After": "3" },
        );
      }

      const target = new URL(operation.corePath + url.search, coreBaseUrl);
      try {
        const dispatch = await options.sessions.dispatch(
          sessionHandle,
          async ({ credentialPayload }) => {
            const credentials = parseCredentialPayload(credentialPayload);
            if (!credentials) {
              return jsonError(
                503,
                "CREDENTIALS_UNAVAILABLE",
                "Authentication is temporarily unavailable",
                { "Retry-After": "3" },
              );
            }
            if (credentials.accessTokenExpiresAt <= now()) {
              return jsonError(401, "AUTHENTICATION_EXPIRED", "Please sign in again");
            }

            let headers: Headers;
            try {
              headers = buildRequestHeaders(request, credentials.accessToken, body !== null);
            } catch {
              return jsonError(400, "INVALID_REQUEST", "Request headers are invalid");
            }

            const init: RequestInit = {
              method: operation.method,
              headers,
              cache: "no-store",
              credentials: "omit",
              redirect: "manual",
              signal: AbortSignal.timeout(timeoutMs),
              body: body === null ? undefined : Buffer.from(body),
            };

            // Invoke fetch before the first await: this is the durable admission's
            // downstream dispatch boundary. No browser cookie or token is forwarded.
            let upstreamPromise: Promise<Response>;
            try {
              upstreamPromise = requestFetch(target, init);
            } catch {
              return jsonError(
                502,
                "CORE_PROXY_UNAVAILABLE",
                "The requested service is temporarily unavailable",
              );
            }
            try {
              const upstream = await upstreamPromise;
              return proxyUpstreamResponse(upstream);
            } catch {
              return jsonError(
                502,
                "CORE_PROXY_UNAVAILABLE",
                "The requested service is temporarily unavailable",
              );
            }
          },
        );

        if (!dispatch) return inactiveSessionResponse();
        return dispatch.result;
      } catch (error) {
        if (
          error instanceof BffCredentialReadError ||
          error instanceof BffSessionStoreUnavailableError
        ) {
          return jsonError(
            503,
            "SESSION_STATE_UNAVAILABLE",
            "Authentication is temporarily unavailable",
            { "Retry-After": "3" },
          );
        }
        return jsonError(
          503,
          "SESSION_STATE_UNAVAILABLE",
          "Authentication is temporarily unavailable",
          { "Retry-After": "3" },
        );
      } finally {
        body?.fill(0);
      }
    },
  });
}
