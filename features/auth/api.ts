"use client";

import { env } from "@/lib/env";
import { fetchWithBff, logoutBffSession } from "@/lib/bff-browser-client";

const API = env.NEXT_PUBLIC_API_URL.replace(/\/$/, "");

export type OAuthProvider = "google" | "microsoft";
export type OAuthStartRes = { authorization_url: string };

/** Browser-visible authentication metadata only; Core tokens are server-owned. */
export type LoginRes = {
  user?: { id: string; email: string };
  memberships?: Array<{ organization_id: string; role: string; status: string }>;
};

export type AuthMethod = {
  method: "PASSWORD" | "GOOGLE" | "MICROSOFT";
  connected: boolean;
  identifier?: string | null;
  last_used_at?: string | null;
  can_disconnect: boolean;
};

export class AuthApiError extends Error {
  code?: string;
  status: number;
  retryAfter?: string | null;

  constructor(message: string, status: number, code?: string, retryAfter?: string | null) {
    super(message);
    this.name = "AuthApiError";
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

async function parseAuthError(res: Response, fallback: string): Promise<AuthApiError> {
  const body = await res.json().catch(() => ({}));
  return new AuthApiError(
    body?.detail?.message || body?.error?.message || fallback,
    res.status,
    body?.detail?.code || body?.error?.code,
    res.headers.get("Retry-After"),
  );
}

async function requestBffJson<T>(
  path: string,
  init: RequestInit,
  fallback: string,
): Promise<T> {
  const res = await fetchWithBff(path, init);
  if (!res.ok) throw await parseAuthError(res, fallback);
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

async function requestPublicJson<T>(
  path: string,
  init: RequestInit,
  fallback: string,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API}${path}`, {
      ...init,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    throw new AuthApiError(fallback, 503, "AUTH_SERVICE_UNAVAILABLE");
  }
  if (!response.ok) throw await parseAuthError(response, fallback);
  return response.json() as Promise<T>;
}

/**
 * OAuth initiation is a same-origin BFF navigation. The server owns state,
 * PKCE verifier, callback binding, code exchange and session creation.
 */
export async function startOAuth(provider: OAuthProvider): Promise<OAuthStartRes> {
  return { authorization_url: `/api/bff/oauth/${provider}/start` };
}

export async function beginOAuth(
  provider: OAuthProvider,
  _redirectUri?: string,
): Promise<string> {
  const result = await startOAuth(provider);
  return result.authorization_url;
}

/** Browser code exchange is intentionally disabled; the BFF callback owns it. */
export async function exchangeOAuthCode(
  _transaction: unknown,
  _code: string,
): Promise<never> {
  throw new AuthApiError(
    "OAuth code exchange is handled by the secure server callback",
    400,
    "OAUTH_SERVER_HANDOFF_REQUIRED",
  );
}

export const startGoogleOAuth = () => startOAuth("google");
export const startMicrosoftOAuth = () => startOAuth("microsoft");

export async function exchangeGoogleCode(_params: {
  code: string;
  state: string;
  code_verifier?: string;
  redirect_uri?: string;
}): Promise<never> {
  return exchangeOAuthCode(null, "");
}

export async function exchangeMicrosoftCode(_params: {
  code: string;
  state: string;
  code_verifier: string;
}): Promise<never> {
  return exchangeOAuthCode(null, "");
}


export async function loginWithPassword(input: {
  email: string;
  password: string;
  loginProof?: string | null;
}): Promise<LoginRes> {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (input.loginProof) headers.set("X-Ondar-Login-Proof", input.loginProof);
  let response: Response;
  try {
    response = await fetch("/api/bff/auth/login", {
      method: "POST",
      headers,
      body: JSON.stringify({ email: input.email, password: input.password }),
      credentials: "same-origin",
      mode: "same-origin",
      redirect: "error",
      cache: "no-store",
    });
  } catch {
    throw new AuthApiError("Sign-in is temporarily unavailable", 503, "AUTH_SERVICE_UNAVAILABLE");
  }
  if (!response.ok) throw await parseAuthError(response, "Sign in failed");
  return response.json() as Promise<LoginRes>;
}


export async function signupWithPassword(input: {
  email: string;
  password: string;
}): Promise<{ message?: string }> {
  return requestPublicJson<{ message?: string }>(
    "/api/v1/auth/signup",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: input.email, password: input.password }),
    },
    "Sign up failed",
  );
}

export async function listAuthMethods(): Promise<{ methods: AuthMethod[] }> {
  return requestBffJson<{ methods: AuthMethod[] }>(
    "/api/bff/core/auth/methods",
    { method: "GET" },
    "Failed to load authentication methods",
  );
}

export async function startGoogleAccountLink(): Promise<{ authorization_url: string }> {
  return requestBffJson<{ authorization_url: string }>(
    "/api/bff/account-link/google/start",
    { method: "POST" },
    "Failed to start Google account linking",
  );
}

export async function linkGoogleAccount(input: {
  password: string;
  state: string;
}): Promise<{ message: string }> {
  if (!input || typeof input.password !== "string" || typeof input.state !== "string") {
    throw new AuthApiError("Invalid account-link request", 400, "INVALID_REQUEST");
  }
  const url = `/api/bff/account-link/google/complete?state=${encodeURIComponent(input.state)}`;
  const response = await fetchWithBff(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: input.password }),
  });
  if (!response.ok) throw await parseAuthError(response, "Failed to link Google account");
  return response.json() as Promise<{ message: string }>;
}

export async function unlinkGoogleAccount(): Promise<{ message: string }> {
  return requestBffJson<{ message: string }>(
    "/api/bff/core/auth/google/unlink",
    { method: "DELETE" },
    "Failed to unlink Google account",
  );
}

export async function linkMicrosoftAccount(): Promise<{ authorization_url: string }> {
  return requestBffJson<{ authorization_url: string }>(
    "/api/bff/account-link/microsoft/start",
    { method: "POST" },
    "Failed to start Microsoft account linking",
  );
}

export const startMicrosoftAccountLink = linkMicrosoftAccount;

export async function unlinkMicrosoftAccount(): Promise<{ message: string }> {
  return requestBffJson<{ message: string }>(
    "/api/bff/core/auth/microsoft/unlink",
    { method: "DELETE" },
    "Failed to unlink Microsoft account",
  );
}

export async function logout(): Promise<void> {
  const response = await logoutBffSession();
  if (!response.ok) throw await parseAuthError(response, "Failed to sign out");
}

// AUTH-RES-006 — challenge endpoints remain public and never receive a BFF session cookie.
export type LoginChallengeStart = {
  challenge_token: string;
  attempt_id: string;
  provider: "turnstile";
  site_key: string;
  expires_in: number;
};

export type LoginChallengeCompleted = { login_proof: string; expires_in: number };

export async function startLoginChallenge(email: string): Promise<LoginChallengeStart> {
  return requestPublicJson<LoginChallengeStart>(
    "/api/v1/auth/admission/challenge/start",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    },
    "Verification is temporarily unavailable",
  );
}

export async function completeLoginChallenge(
  email: string,
  challenge: LoginChallengeStart,
  providerToken: string,
): Promise<LoginChallengeCompleted> {
  return requestPublicJson<LoginChallengeCompleted>(
    "/api/v1/auth/admission/challenge/complete",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        challenge_token: challenge.challenge_token,
        provider_token: providerToken,
      }),
    },
    "Verification could not be completed",
  );
}
