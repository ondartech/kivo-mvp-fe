import { createHash } from "node:crypto";

import type { BffRouteResponse } from "@/lib/server/bff/session-route-boundary";

export type BffOAuthProvider = "google" | "microsoft";

export const BFF_OAUTH_TRANSACTION_TTL_SECONDS = 10 * 60;
export const BFF_OAUTH_COOKIE_PREFIX = "__Host-ondar_oauth_";

export type BffOAuthTransaction = {
  version: 1;
  provider: BffOAuthProvider;
  state: string;
  codeVerifier: string;
  redirectUri: string;
  issuedAt: number;
  expiresAt: number;
};

export type BffOAuthStartResult = {
  authorization_url: string;
  state: string;
  code_verifier: string;
};

export type BffOAuthLoginResult = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  user: { id: string; email: string };
  memberships: Array<{
    organization_id: string;
    role: string;
    status: string;
  }>;
};

export interface BffOAuthCoreClient {
  /**
   * Calls Core's public OAuth start endpoint from the server. Google receives
   * the configured BFF callback URI; Microsoft's Core configuration must use
   * the same callback URI because its current start contract has no URI input.
   */
  start(
    provider: BffOAuthProvider,
    redirectUri: string,
  ): Promise<BffOAuthStartResult>;

  /** Redeems the one-time Core OAuth transaction from the server only. */
  exchange(input: {
    provider: BffOAuthProvider;
    code: string;
    state: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<BffOAuthLoginResult>;

  /** Best-effort cleanup if Core issued credentials but BFF session creation failed. */
  logout(input: { accessToken: string; refreshToken: string }): Promise<void>;
}

export interface BffOAuthTransactionProtector {
  /** Authenticated encryption; state/provider/redirect URI are inside the protected payload. */
  seal(transaction: BffOAuthTransaction): Promise<string>;
  /** Must authenticate before returning parsed data; callers validate every field. */
  open(value: string): Promise<unknown>;
}

export interface BffOAuthCookieRequest {
  cookies: {
    get(name: string): { value: string } | undefined;
  };
  headers?: {
    get(name: string): string | null;
  };
}

export interface BffOAuthCookieResponse extends BffRouteResponse {
  headers: {
    set(name: string, value: string): void;
  };
}

export interface BffOAuthSessionRuntime {
  createSession(
    input: { credentialPayload: Uint8Array },
    response: BffRouteResponse,
  ): Promise<{ sessionId: string; absoluteExpiresAt: string }>;
}

export type BffOAuthDependencies = {
  core: BffOAuthCoreClient;
  transactionProtector: BffOAuthTransactionProtector;
  sessions: BffOAuthSessionRuntime;
  callbackUris: Record<BffOAuthProvider, string>;
  now?: () => number;
};

export type BffOAuthStartOutcome = {
  authorizationUrl: string;
  state: string;
};

export type BffOAuthCallbackOutcome =
  | { status: "authenticated"; redirectTo: "/app/dashboard" | "/onboarding" }
  | { status: "failed"; errorCode: "OAUTH_FAILED" | "ACCOUNT_LINK_REQUIRED" };

export class BffOAuthFlowError extends Error {
  readonly code: "OAUTH_FAILED" | "ACCOUNT_LINK_REQUIRED";

  constructor(code: "OAUTH_FAILED" | "ACCOUNT_LINK_REQUIRED" = "OAUTH_FAILED") {
    super(code === "ACCOUNT_LINK_REQUIRED"
      ? "An existing Ondar account must be authenticated before connecting this provider."
      : "Sign-in could not be completed. Start again from Ondar.");
    this.name = "BffOAuthFlowError";
    this.code = code;
  }
}

const COOKIE_OPTIONS = {
  httpOnly: true as const,
  secure: true as const,
  sameSite: "lax" as const,
  path: "/" as const,
};

function nowSeconds(dependencies: BffOAuthDependencies): number {
  const value = (dependencies.now ?? (() => Date.now()))();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BffOAuthFlowError();
  }
  return Math.floor(value / 1000);
}

function validateCallbackUri(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BffOAuthFlowError();
  }
  const localHttp = url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (
    (url.protocol !== "https:" && !localHttp) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new BffOAuthFlowError();
  }
  return url;
}

function validateProvider(provider: string): asserts provider is BffOAuthProvider {
  if (provider !== "google" && provider !== "microsoft") {
    throw new BffOAuthFlowError();
  }
}

function validateState(state: string): void {
  if (!/^[A-Za-z0-9._~-]{32,128}$/.test(state)) {
    throw new BffOAuthFlowError();
  }
}

function validateCodeVerifier(value: string): void {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(value)) {
    throw new BffOAuthFlowError();
  }
}

function cookieName(state: string): string {
  validateState(state);
  return BFF_OAUTH_COOKIE_PREFIX + state;
}

function setNoStore(response: BffOAuthCookieResponse): void {
  response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Expires", "0");
}

function clearTransactionCookie(
  response: BffOAuthCookieResponse,
  state: string,
): void {
  response.cookies.set(cookieName(state), "", {
    ...COOKIE_OPTIONS,
    maxAge: 0,
  });
}

function validateAuthorizationUrl(
  provider: BffOAuthProvider,
  value: string,
  expectedState: string,
  codeVerifier: string,
  redirectUri: string,
): string {
  if (typeof value !== "string" || value.length > 8192) {
    throw new BffOAuthFlowError();
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BffOAuthFlowError();
  }
  const expectedPath = provider === "google"
    ? "/o/oauth2/v2/auth"
    : "/common/oauth2/v2.0/authorize";
  const expectedChallenge = createHash("sha256")
    .update(codeVerifier, "utf8")
    .digest("base64url");
  const states = url.searchParams.getAll("state");
  const challenges = url.searchParams.getAll("code_challenge");
  const challengeMethods = url.searchParams.getAll("code_challenge_method");
  const redirectUris = url.searchParams.getAll("redirect_uri");
  const responseTypes = url.searchParams.getAll("response_type");
  const nonces = url.searchParams.getAll("nonce");
  const clientIds = url.searchParams.getAll("client_id");
  const scopes = url.searchParams.getAll("scope");
  const responseModes = url.searchParams.getAll("response_mode");
  const scopeValues = scopes.length === 1 ? scopes[0].split(/\s+/).filter(Boolean).sort() : [];
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.pathname !== expectedPath ||
    url.username ||
    url.password ||
    url.hash ||
    (provider === "google" && url.hostname !== "accounts.google.com") ||
    (provider === "microsoft" && url.hostname !== "login.microsoftonline.com") ||
    states.length !== 1 ||
    states[0] !== expectedState ||
    challenges.length !== 1 ||
    challenges[0] !== expectedChallenge ||
    challengeMethods.length !== 1 ||
    challengeMethods[0] !== "S256" ||
    redirectUris.length !== 1 ||
    redirectUris[0] !== redirectUri ||
    responseTypes.length !== 1 ||
    responseTypes[0] !== "code" ||
    (provider === "microsoft" && (nonces.length !== 1 || !/^[A-Za-z0-9._~-]{32,128}$/.test(nonces[0] ?? ""))) ||
    (provider === "google" && nonces.length !== 0) ||
    clientIds.length !== 1 ||
    !clientIds[0] ||
    clientIds[0].length > 512 ||
    scopes.length !== 1 ||
    scopeValues.join(" ") !== "email openid profile" ||
    responseModes.length > 1 ||
    (responseModes.length === 1 && responseModes[0] !== "query")
  ) {
    throw new BffOAuthFlowError();
  }
  return url.toString();
}

function isTransaction(value: unknown): value is BffOAuthTransaction {
  if (!value || typeof value !== "object") return false;
  const transaction = value as Partial<BffOAuthTransaction>;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const expectedKeys = [
    "codeVerifier",
    "expiresAt",
    "issuedAt",
    "provider",
    "redirectUri",
    "state",
    "version",
  ];
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index])
  ) return false;
  return (
    transaction.version === 1 &&
    (transaction.provider === "google" || transaction.provider === "microsoft") &&
    typeof transaction.state === "string" &&
    /^[A-Za-z0-9._~-]{32,128}$/.test(transaction.state) &&
    typeof transaction.codeVerifier === "string" &&
    /^[A-Za-z0-9._~-]{43,128}$/.test(transaction.codeVerifier) &&
    typeof transaction.redirectUri === "string" &&
    typeof transaction.issuedAt === "number" &&
    Number.isSafeInteger(transaction.issuedAt) &&
    typeof transaction.expiresAt === "number" &&
    Number.isSafeInteger(transaction.expiresAt) &&
    transaction.expiresAt > transaction.issuedAt &&
    transaction.expiresAt - transaction.issuedAt <= BFF_OAUTH_TRANSACTION_TTL_SECONDS
  );
}

function serializeCredentialPayload(
  login: BffOAuthLoginResult,
  now: number,
): Uint8Array {
  if (
    typeof login.access_token !== "string" ||
    login.access_token.length < 1 ||
    login.access_token.length > 16384 ||
    typeof login.refresh_token !== "string" ||
    login.refresh_token.length < 43 ||
    login.refresh_token.length > 128 ||
    !Number.isSafeInteger(login.expires_in) ||
    login.expires_in < 1 ||
    login.expires_in > 3600 ||
    !login.user ||
    typeof login.user.id !== "string" ||
    login.user.id.length < 1 ||
    login.user.id.length > 128 ||
    typeof login.user.email !== "string" ||
    login.user.email.length < 3 ||
    login.user.email.length > 320 ||
    !Array.isArray(login.memberships) ||
    login.memberships.length > 256 ||
    login.memberships.some((membership) =>
      !membership ||
      typeof membership.organization_id !== "string" ||
      membership.organization_id.length < 1 ||
      membership.organization_id.length > 128 ||
      typeof membership.role !== "string" ||
      membership.role.length < 1 ||
      membership.role.length > 64 ||
      typeof membership.status !== "string" ||
      membership.status.length < 1 ||
      membership.status.length > 32
    )
  ) {
    throw new BffOAuthFlowError();
  }

  const payload = JSON.stringify({
    version: 1,
    access_token: login.access_token,
    refresh_token: login.refresh_token,
    access_token_expires_at: new Date(now + login.expires_in * 1000).toISOString(),
  });
  return new TextEncoder().encode(payload);
}

/**
 * Starts OAuth without returning the PKCE verifier to browser JavaScript.
 * Each state has its own short-lived host-only cookie so parallel provider
 * attempts do not overwrite each other.
 */
export async function startBffOAuth(
  providerValue: string,
  request: BffOAuthCookieRequest,
  response: BffOAuthCookieResponse,
  dependencies: BffOAuthDependencies,
): Promise<BffOAuthStartOutcome> {
  setNoStore(response);
  validateProvider(providerValue);
  const callbackUrl = validateCallbackUri(dependencies.callbackUris[providerValue]);
  const requestOrigin = request.headers?.get("origin");
  const fetchSite = request.headers?.get("sec-fetch-site");
  if (
    !requestOrigin ||
    requestOrigin !== callbackUrl.origin ||
    (fetchSite !== null && fetchSite !== undefined && fetchSite !== "same-origin")
  ) {
    throw new BffOAuthFlowError();
  }
  const callbackUri = callbackUrl.toString();
  let started: BffOAuthStartResult;
  try {
    started = await dependencies.core.start(providerValue, callbackUri);
  } catch {
    throw new BffOAuthFlowError();
  }

  if (!started || typeof started !== "object") throw new BffOAuthFlowError();
  validateState(started.state);
  validateCodeVerifier(started.code_verifier);
  const authorizationUrl = validateAuthorizationUrl(
    providerValue,
    started.authorization_url,
    started.state,
    started.code_verifier,
    callbackUri,
  );

  const issuedAt = nowSeconds(dependencies);
  const transaction: BffOAuthTransaction = {
    version: 1,
    provider: providerValue,
    state: started.state,
    codeVerifier: started.code_verifier,
    redirectUri: callbackUri,
    issuedAt,
    expiresAt: issuedAt + BFF_OAUTH_TRANSACTION_TTL_SECONDS,
  };
  let protectedValue: string;
  try {
    protectedValue = await dependencies.transactionProtector.seal(transaction);
  } catch {
    throw new BffOAuthFlowError();
  }
  if (
    typeof protectedValue !== "string" ||
    !/^[A-Za-z0-9._~-]{32,3000}$/.test(protectedValue)
  ) {
    throw new BffOAuthFlowError();
  }

  response.cookies.set(cookieName(started.state), protectedValue, {
    ...COOKIE_OPTIONS,
    maxAge: BFF_OAUTH_TRANSACTION_TTL_SECONDS,
  });

  return { authorizationUrl, state: started.state };
}

/**
 * Redeems the callback server-side, persists Core credentials in the BFF
 * session service, and returns only a fixed same-origin destination.
 */
export async function completeBffOAuth(
  input: {
    provider: string;
    code?: string | null;
    state?: string | null;
    providerError?: string | null;
  },
  request: BffOAuthCookieRequest,
  response: BffOAuthCookieResponse,
  dependencies: BffOAuthDependencies,
): Promise<BffOAuthCallbackOutcome> {
  setNoStore(response);
  try {
    validateProvider(input.provider);
    if (!input.state) throw new BffOAuthFlowError();
    validateState(input.state);
    const name = cookieName(input.state);
    const sealed = request.cookies.get(name)?.value;
    clearTransactionCookie(response, input.state);

    if (input.providerError) throw new BffOAuthFlowError();
    if (!input.code || input.code.length > 4096 || !sealed) {
      throw new BffOAuthFlowError();
    }

    let decoded: unknown;
    try {
      decoded = await dependencies.transactionProtector.open(sealed);
    } catch {
      throw new BffOAuthFlowError();
    }
    if (!isTransaction(decoded)) throw new BffOAuthFlowError();

    const now = nowSeconds(dependencies);
    const callbackUri = validateCallbackUri(dependencies.callbackUris[input.provider]).toString();
    if (
      decoded.provider !== input.provider ||
      decoded.state !== input.state ||
      decoded.redirectUri !== callbackUri ||
      decoded.issuedAt > now ||
      decoded.expiresAt <= now
    ) {
      throw new BffOAuthFlowError();
    }

    let login: BffOAuthLoginResult;
    try {
      login = await dependencies.core.exchange({
        provider: decoded.provider,
        code: input.code,
        state: decoded.state,
        codeVerifier: decoded.codeVerifier,
        redirectUri: decoded.redirectUri,
      });
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ACCOUNT_LINK_REQUIRED"
      ) {
        throw new BffOAuthFlowError("ACCOUNT_LINK_REQUIRED");
      }
      throw new BffOAuthFlowError();
    }

    let credentialPayload: Uint8Array | null = null;
    try {
      credentialPayload = serializeCredentialPayload(login, now * 1000);
      await dependencies.sessions.createSession({ credentialPayload }, response);
    } catch {
      if (
        login &&
        typeof login.access_token === "string" &&
        typeof login.refresh_token === "string"
      ) {
        try {
          await dependencies.core.logout({
            accessToken: login.access_token,
            refreshToken: login.refresh_token,
          });
        } catch {
          // Cleanup is best-effort; no token or provider diagnostic is disclosed.
        }
      }
      throw new BffOAuthFlowError();
    } finally {
      credentialPayload?.fill(0);
    }

    const hasActiveMembership = login.memberships.some(
      (membership) => membership?.status === "ACTIVE",
    );
    return {
      status: "authenticated",
      redirectTo: hasActiveMembership ? "/app/dashboard" : "/onboarding",
    };
  } catch (error) {
    if (error instanceof BffOAuthFlowError) {
      return { status: "failed", errorCode: error.code };
    }
    return { status: "failed", errorCode: "OAUTH_FAILED" };
  }
}
