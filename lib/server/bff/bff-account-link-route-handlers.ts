import { createHash } from "node:crypto";
import {
  BFF_CSRF_COOKIE_NAME,
  verifyBffCsrfToken,
} from "@/lib/server/bff/csrf-protection";
import { parseBffCredentialPayload } from "@/lib/server/bff/credential-payload";
import { BFF_OAUTH_TRANSACTION_TTL_SECONDS, BFF_OAUTH_COOKIE_PREFIX, type BffOAuthProvider, type BffOAuthTransaction, type BffOAuthTransactionProtector } from "@/lib/server/bff/oauth-flow";
import type { BffRuntime } from "@/lib/server/bff/runtime";
import { BffAccountLinkCoreClientError, type BffAccountLinkCoreClient } from "@/lib/server/bff/bff-account-link-core-client";
import type { BffRouteRequest, BffRouteResponse } from "@/lib/server/bff/session-route-boundary";

const NO_STORE = "no-store, no-cache, must-revalidate, max-age=0";
const MAX_COOKIE_HEADER = 16_384;
const COOKIE_OPTIONS = { httpOnly: true as const, secure: true as const, sameSite: "lax" as const, path: "/" as const };
type LinkTransaction = BffOAuthTransaction & {
  purpose: "ACCOUNT_LINK";
  bffSessionId: string;
  credentialVersion: number;
  authorizationCode?: string;
  callbackReceivedAt?: number;
};

type CookieWrite = { name: string; value: string; options: typeof COOKIE_OPTIONS & { maxAge: number } };

function parseCookies(header: string | null): Map<string, string | undefined> {
  const values = new Map<string, string | undefined>();
  if (!header || header.length > MAX_COOKIE_HEADER) return values;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (values.has(name)) values.set(name, undefined);
    else values.set(name, value.length <= 4096 ? value : undefined);
  }
  return values;
}

function adapters(request: Request) {
  const values = parseCookies(request.headers.get("cookie"));
  const writes: CookieWrite[] = [];
  const routeRequest: BffRouteRequest = { cookies: { get: name => {
    const value = values.get(name);
    return value === undefined ? undefined : { value };
  }}};
  const routeResponse: BffRouteResponse = { cookies: { set: (name, value, options) => {
    writes.push({ name, value, options });
  }}};
  const commit = (status: number, body?: unknown, location?: URL): Response => {
    const headers = new Headers({
      "Cache-Control": NO_STORE, "Pragma": "no-cache", "Expires": "0",
      "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
    });
    if (location) headers.set("Location", location.toString());
    if (body !== undefined) headers.set("Content-Type", "application/json; charset=utf-8");
    for (const item of writes) headers.append("Set-Cookie", [
      `${item.name}=${item.value}`, "Path=/", `Max-Age=${item.options.maxAge}`,
      "SameSite=Lax", "Secure", "HttpOnly",
    ].join("; "));
    return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
  };
  return { routeRequest, routeResponse, cookie: (name: string) => values.get(name) ?? null, commit };
}

function safeProvider(value: string): value is BffOAuthProvider {
  return value === "google" || value === "microsoft";
}
function stateValid(value: string): boolean { return /^[A-Za-z0-9._~-]{32,128}$/.test(value); }
function verifierValid(value: string): boolean { return /^[A-Za-z0-9._~-]{43,128}$/.test(value); }
function cookieName(state: string): string {
  if (!stateValid(state)) throw new Error("invalid state");
  return BFF_OAUTH_COOKIE_PREFIX + state;
}
function sameOrigin(request: Request, origins: ReadonlySet<string>): boolean {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  return origin !== null && origins.has(origin) && (site === null || site === "same-origin");
}

function validateOrigins(values: readonly string[]): Set<string> {
  if (!Array.isArray(values) || values.length < 1 || values.length > 16) {
    throw new Error("BFF account-link origin configuration is invalid");
  }
  const result = new Set<string>();
  for (const value of values) {
    let url: URL;
    try { url = new URL(value); }
    catch { throw new Error("BFF account-link origin configuration is invalid"); }
    const localHttp = url.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(url.hostname);
    if ((url.protocol !== "https:" && !localHttp) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash || url.origin !== value) {
      throw new Error("BFF account-link origin configuration is invalid");
    }
    result.add(url.origin);
  }
  if (result.size !== values.length) {
    throw new Error("BFF account-link origin configuration contains duplicates");
  }
  return result;
}
function callbackUrl(value: string): URL {
  const url = new URL(value);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  if ((url.protocol !== "https:" && !local) || url.username || url.password || url.search || url.hash) throw new Error("invalid callback");
  return url;
}
function jsonError(status: number, code: string): Response {
  return new Response(JSON.stringify({ detail: { code, message: "Account linking could not be completed.", details: {} } }), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": NO_STORE, "Pragma": "no-cache", "Referrer-Policy": "no-referrer" },
  });
}
function transactionValid(value: unknown, provider: BffOAuthProvider, sessionId: string, version: number, now: number): value is LinkTransaction {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<LinkTransaction>;
  const baseKeys = [
    "bffSessionId", "codeVerifier", "credentialVersion", "expiresAt",
    "issuedAt", "provider", "purpose", "redirectUri", "state", "version",
  ];
  const pendingKeys = [...baseKeys, "authorizationCode", "callbackReceivedAt"].sort();
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const baseShape = keys.length === baseKeys.length &&
    keys.every((key, index) => key === [...baseKeys].sort()[index]);
  const pendingShape = provider === "google" &&
    keys.length === pendingKeys.length &&
    keys.every((key, index) => key === pendingKeys[index]);
  if (!baseShape && !pendingShape) return false;
  if (pendingShape && (
    typeof item.authorizationCode !== "string" ||
    item.authorizationCode.length < 1 ||
    item.authorizationCode.length > 1024 ||
    typeof item.callbackReceivedAt !== "number" ||
    !Number.isSafeInteger(item.callbackReceivedAt) ||
    item.callbackReceivedAt > now
  )) return false;
  return item.version === 1 && item.purpose === "ACCOUNT_LINK" && item.provider === provider &&
    item.bffSessionId === sessionId && typeof item.credentialVersion === "number" &&
    Number.isSafeInteger(item.credentialVersion) && item.credentialVersion >= 1 && item.credentialVersion <= version &&
    typeof item.state === "string" && stateValid(item.state) &&
    typeof item.codeVerifier === "string" && verifierValid(item.codeVerifier) &&
    typeof item.redirectUri === "string" && typeof item.issuedAt === "number" &&
    Number.isSafeInteger(item.issuedAt) && typeof item.expiresAt === "number" &&
    Number.isSafeInteger(item.expiresAt) && item.issuedAt <= now && item.expiresAt > now &&
    item.expiresAt - item.issuedAt <= BFF_OAUTH_TRANSACTION_TTL_SECONDS;
}

export function createBffAccountLinkRouteHandlers(options: {
  sessions: BffRuntime;
  core: BffAccountLinkCoreClient;
  transactionProtector: BffOAuthTransactionProtector;
  callbackUris: Record<BffOAuthProvider, string>;
  allowedOrigins: readonly string[];
  csrfKey: Uint8Array;
  now?: () => number;
}) {
  const origins = validateOrigins(options.allowedOrigins);
  const now = options.now ?? Date.now;
  if (!options.sessions || !options.core || !options.transactionProtector ||
      !(options.csrfKey instanceof Uint8Array) || options.csrfKey.byteLength < 32 ||
      origins.size !== options.allowedOrigins.length || origins.size < 1) {
    throw new Error("BFF account-link dependencies are incomplete");
  }

  async function current(request: Request, adapter: ReturnType<typeof adapters>, requireCsrf: boolean) {
    const session = await options.sessions.resolveSession(adapter.routeRequest);
    if (!session) return null;
    if (requireCsrf && !verifyBffCsrfToken(
      adapter.cookie(BFF_CSRF_COOKIE_NAME), request.headers.get("x-ondar-csrf"),
      session.sessionId, options.csrfKey, now(),
    )) return null;
    const payload = await options.sessions.readCredentials(adapter.routeRequest);
    if (!payload) return null;
    try {
      const credentials = parseBffCredentialPayload(payload);
      if (!credentials) return null;
      return { session, credentials };
    } finally { payload.fill(0); }
  }

  async function start(request: Request, providerValue: string): Promise<Response> {
    if (!safeProvider(providerValue)) return jsonError(404, "NOT_FOUND");
    if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED");
    if (request.body !== null) return jsonError(400, "INVALID_REQUEST");
    if (!sameOrigin(request, origins)) return jsonError(403, "REQUEST_REJECTED");
    const adapter = adapters(request);
    try {
      const active = await current(request, adapter, true);
      if (!active) return jsonError(401, "SESSION_OR_CSRF_INVALID");
      if (active.credentials.accessTokenExpiresAt <= now()) return jsonError(401, "AUTHENTICATION_EXPIRED");
      const redirectUri = callbackUrl(options.callbackUris[providerValue]).toString();
      const started = providerValue === "google"
        ? await options.core.startGoogleLink(active.credentials.accessToken, redirectUri)
        : await options.core.startMicrosoftLink(active.credentials.accessToken, redirectUri);
      if (!stateValid(started.state) || !verifierValid(started.code_verifier)) return jsonError(502, "OAUTH_START_FAILED");
      const authorization = new URL(started.authorization_url);
      const expectedHost = providerValue === "google" ? "accounts.google.com" : "login.microsoftonline.com";
      const expectedPath = providerValue === "google" ? "/o/oauth2/v2/auth" : "/common/oauth2/v2.0/authorize";
      const expectedChallenge = createHash("sha256").update(started.code_verifier, "utf8").digest("base64url");
      const states = authorization.searchParams.getAll("state");
      const redirects = authorization.searchParams.getAll("redirect_uri");
      const challenges = authorization.searchParams.getAll("code_challenge");
      const challengeMethods = authorization.searchParams.getAll("code_challenge_method");
      const responseTypes = authorization.searchParams.getAll("response_type");
      const nonces = authorization.searchParams.getAll("nonce");
      const scopes = authorization.searchParams.getAll("scope");
      const clientIds = authorization.searchParams.getAll("client_id");
      const responseModes = authorization.searchParams.getAll("response_mode");
      if (authorization.protocol !== "https:" || authorization.port || authorization.hostname !== expectedHost ||
          authorization.pathname !== expectedPath || authorization.username || authorization.password || authorization.hash ||
          states.length !== 1 || states[0] !== started.state ||
          redirects.length !== 1 || redirects[0] !== redirectUri ||
          challenges.length !== 1 || challenges[0] !== expectedChallenge ||
          challengeMethods.length !== 1 || challengeMethods[0] !== "S256" ||
          responseTypes.length !== 1 || responseTypes[0] !== "code" ||
          clientIds.length !== 1 || !clientIds[0] || clientIds[0].length > 512 ||
          responseModes.length > 1 ||
          (providerValue === "microsoft" && (responseModes.length !== 1 || responseModes[0] !== "query")) ||
          (providerValue === "google" && responseModes.length === 1 && responseModes[0] !== "query") ||
          (providerValue === "microsoft" && (nonces.length !== 1 || !/^[A-Za-z0-9._~-]{32,128}$/.test(nonces[0] ?? ""))) ||
          (providerValue === "google" && nonces.length !== 0) ||
          scopes.length !== 1 || scopes[0].split(/\s+/).filter(Boolean).sort().join(" ") !== "email openid profile") {
        return jsonError(502, "OAUTH_START_FAILED");
      }
      const issuedAt = Math.floor(now() / 1000);
      const transaction: LinkTransaction = {
        version: 1, provider: providerValue, state: started.state,
        codeVerifier: started.code_verifier, redirectUri, issuedAt,
        expiresAt: issuedAt + BFF_OAUTH_TRANSACTION_TTL_SECONDS,
        purpose: "ACCOUNT_LINK", bffSessionId: active.session.sessionId,
        credentialVersion: active.session.version,
      };
      const sealed = await options.transactionProtector.seal(transaction);
      if (typeof sealed !== "string" || sealed.length > 3000) return jsonError(503, "OAUTH_START_FAILED");
      adapter.routeResponse.cookies.set(cookieName(started.state), sealed, {
        ...COOKIE_OPTIONS, maxAge: BFF_OAUTH_TRANSACTION_TTL_SECONDS,
      });
      return adapter.commit(200, { authorization_url: authorization.toString() });
    } catch (error) {
      if (error instanceof BffAccountLinkCoreClientError) {
        return adapter.commit(error.status, { detail: { code: error.code, message: "Account linking could not be started." } });
      }
      return adapter.commit(503, { detail: { code: "OAUTH_START_FAILED", message: "Account linking is temporarily unavailable." } });
    }
  }

  async function callback(request: Request, providerValue: string): Promise<Response> {
    if (!safeProvider(providerValue)) return jsonError(404, "NOT_FOUND");
    if (request.method !== "GET") return jsonError(405, "METHOD_NOT_ALLOWED");
    const adapter = adapters(request);
    if (request.url.length > 8192) return jsonError(400, "INVALID_CALLBACK");
    let callback: URL;
    try { callback = new URL(request.url); } catch { return jsonError(400, "INVALID_CALLBACK"); }
    const expected = callbackUrl(options.callbackUris[providerValue]);
    const states = callback.searchParams.getAll("state");
    const codes = callback.searchParams.getAll("code");
    const errors = callback.searchParams.getAll("error");
    if (callback.origin !== expected.origin || callback.pathname !== expected.pathname ||
        callback.username || callback.password || callback.hash ||
        states.length !== 1 || codes.length > 1 || errors.length > 1 ||
        (codes.length === 1 && errors.length === 1) ||
        callback.searchParams.size > 12) return jsonError(400, "INVALID_CALLBACK");
    const state = states[0];
    if (!state || !stateValid(state)) return jsonError(400, "INVALID_CALLBACK");
    const name = cookieName(state);
    const sealed = adapter.cookie(name);
    const active = await current(request, adapter, false);
    if (!active || active.credentials.accessTokenExpiresAt <= now() || !sealed || errors.length || codes.length !== 1 || !codes[0] || codes[0].length > 1024) {
      adapter.routeResponse.cookies.set(name, "", { ...COOKIE_OPTIONS, maxAge: 0 });
      return adapter.commit(303, undefined, new URL(`/app/settings/security?account_link=${providerValue}&status=failed`, expected.origin));
    }
    let decoded: unknown;
    try { decoded = await options.transactionProtector.open(sealed); }
    catch { decoded = null; }
    const timestamp = Math.floor(now() / 1000);
    if (!transactionValid(decoded, providerValue, active.session.sessionId, active.session.version, timestamp) ||
        decoded.state !== state || decoded.redirectUri !== expected.toString()) {
      adapter.routeResponse.cookies.set(name, "", { ...COOKIE_OPTIONS, maxAge: 0 });
      return adapter.commit(303, undefined, new URL(`/app/settings/security?account_link=${providerValue}&status=expired`, expected.origin));
    }
    if (providerValue === "google") {
      if (decoded.authorizationCode !== undefined || decoded.callbackReceivedAt !== undefined) {
        adapter.routeResponse.cookies.set(name, "", { ...COOKIE_OPTIONS, maxAge: 0 });
        return adapter.commit(303, undefined, new URL("/app/settings/security?account_link=google&status=expired", expected.origin));
      }
      const pending: LinkTransaction = { ...decoded, authorizationCode: codes[0], callbackReceivedAt: timestamp };
      const protectedPending = await options.transactionProtector.seal(pending);
      adapter.routeResponse.cookies.set(name, protectedPending, { ...COOKIE_OPTIONS, maxAge: Math.max(1, decoded.expiresAt - timestamp) });
      const destination = new URL("/app/settings/security?account_link=google&status=password_required", expected.origin);
      destination.hash = `state=${encodeURIComponent(state)}`;
      return adapter.commit(303, undefined, destination);
    }

    adapter.routeResponse.cookies.set(name, "", { ...COOKIE_OPTIONS, maxAge: 0 });
    try {
      await options.core.completeMicrosoftLink({
        accessToken: active.credentials.accessToken, code: codes[0],
        state, codeVerifier: decoded.codeVerifier,
      });
      return adapter.commit(303, undefined, new URL("/app/settings/security?account_link=microsoft&status=linked", expected.origin));
    } catch {
      return adapter.commit(303, undefined, new URL("/app/settings/security?account_link=microsoft&status=failed", expected.origin));
    }
  }

  async function completeGoogle(request: Request): Promise<Response> {
    if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED");
    if (!sameOrigin(request, origins)) return jsonError(403, "REQUEST_REJECTED");
    const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (type !== "application/json") return jsonError(415, "UNSUPPORTED_MEDIA_TYPE");
    const length = request.headers.get("content-length");
    if (length && (!/^\d+$/.test(length) || Number(length) > 1024)) return jsonError(413, "REQUEST_TOO_LARGE");
    let body: unknown;
    try {
      const reader = request.body?.getReader();
      if (!reader) return jsonError(400, "INVALID_REQUEST");
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > 1024) {
            await reader.cancel();
            return jsonError(413, "REQUEST_TOO_LARGE");
          }
          chunks.push(part.value);
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
        finally { bytes.fill(0); }
      } finally {
        for (const chunk of chunks) chunk.fill(0);
      }
    } catch { return jsonError(400, "INVALID_REQUEST"); }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body as object).length !== 2 ||
        typeof (body as Record<string, unknown>).password !== "string" ||
        typeof (body as Record<string, unknown>).state !== "string" ||
        !stateValid((body as Record<string, string>).state) ||
        ((body as Record<string, unknown>).password as string).length < 8 ||
        ((body as Record<string, unknown>).password as string).length > 128) return jsonError(400, "INVALID_REQUEST");
    const adapter = adapters(request);
    const active = await current(request, adapter, true);
    if (!active) return jsonError(401, "SESSION_OR_CSRF_INVALID");
    if (active.credentials.accessTokenExpiresAt <= now()) return jsonError(401, "AUTHENTICATION_EXPIRED");
    const state = (body as Record<string, string>).state;
    const name = cookieName(state);
    const sealed = adapter.cookie(name);
    if (!sealed) return jsonError(400, "LINK_TRANSACTION_INVALID");
    let decoded: unknown;
    try { decoded = await options.transactionProtector.open(sealed); } catch { decoded = null; }
    const timestamp = Math.floor(now() / 1000);
    if (!transactionValid(decoded, "google", active.session.sessionId, active.session.version, timestamp) ||
        typeof decoded.authorizationCode !== "string" || decoded.authorizationCode.length < 1 ||
        decoded.authorizationCode.length > 1024 || typeof decoded.callbackReceivedAt !== "number" || !Number.isSafeInteger(decoded.callbackReceivedAt) ||
        decoded.callbackReceivedAt > timestamp || timestamp - decoded.callbackReceivedAt > 300) {
      adapter.routeResponse.cookies.set(name, "", { ...COOKIE_OPTIONS, maxAge: 0 });
      return adapter.commit(400, { detail: { code: "LINK_TRANSACTION_INVALID", message: "Start account linking again." } });
    }
    try {
      const result = await options.core.completeGoogleLink({
        accessToken: active.credentials.accessToken,
        password: (body as Record<string, string>).password,
        code: decoded.authorizationCode, state: decoded.state,
        codeVerifier: decoded.codeVerifier, redirectUri: decoded.redirectUri,
      });
      adapter.routeResponse.cookies.set(name, "", { ...COOKIE_OPTIONS, maxAge: 0 });
      return adapter.commit(200, result);
    } catch (error) {
      if (error instanceof BffAccountLinkCoreClientError && error.code === "INVALID_CREDENTIALS") {
        return adapter.commit(error.status, { detail: { code: error.code, message: "The password was not accepted. Try again." } });
      }
      adapter.routeResponse.cookies.set(name, "", { ...COOKIE_OPTIONS, maxAge: 0 });
      if (error instanceof BffAccountLinkCoreClientError) {
        return adapter.commit(error.status, { detail: { code: error.code, message: "Google account linking could not be completed." } });
      }
      return adapter.commit(502, { detail: { code: "GOOGLE_LINK_FAILED", message: "Google account linking failed. Start again if the authorization has expired." } });
    }
  }

  return Object.freeze({ start, callback, completeGoogle });
}
