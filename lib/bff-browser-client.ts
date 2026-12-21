"use client";

export class BffBrowserRequestError extends Error {
  constructor() {
    super("The request could not be securely prepared. Reload and try again.");
    this.name = "BffBrowserRequestError";
  }
}

const CSRF_COOKIE_NAME = "__Host-ondar_csrf";
const CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{96}$/;
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function readBffCsrfCookie(cookieHeader: string): string | null {
  if (typeof cookieHeader !== "string" || cookieHeader.length > 16_384) {
    return null;
  }

  let token: string | null = null;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    if (name !== CSRF_COOKIE_NAME) continue;
    if (token !== null) return null;
    const value = part.slice(separator + 1).trim();
    if (!CSRF_TOKEN_PATTERN.test(value)) return null;
    token = value;
  }
  return token;
}

async function ensureBffCsrfToken(): Promise<string> {
  // Ask the server to validate/refresh the token so a key rotation or expiry
  // cannot leave a syntactically valid but unusable cookie in the browser.
  let response: Response;
  try {
    response = await fetch("/api/bff/csrf", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { Accept: "application/json" },
    });
  } catch {
    throw new BffBrowserRequestError();
  }
  if (response.status !== 204) throw new BffBrowserRequestError();

  const issued = readBffCsrfCookie(document.cookie);
  if (!issued) throw new BffBrowserRequestError();
  return issued;
}

/**
 * Same-origin BFF client. It never reads or sends a Core access token; the
 * HttpOnly BFF session cookie is attached by the browser and CSRF proof is
 * echoed only for state-changing methods.
 */
export async function fetchWithBff(
  input: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  let target: URL;
  try {
    target = new URL(input.toString(), window.location.origin);
  } catch {
    throw new BffBrowserRequestError();
  }
  if (
    target.origin !== window.location.origin ||
    (!target.pathname.startsWith("/api/bff/core/") && !target.pathname.startsWith("/api/bff/account-link/")) ||
    target.username ||
    target.password ||
    target.hash
  ) {
    throw new BffBrowserRequestError();
  }

  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  headers.delete("Authorization");
  headers.delete("Cookie");
  headers.delete("X-Ondar-CSRF");
  const requestId = globalThis.crypto.randomUUID();
  headers.set("X-Request-Id", requestId);
  headers.set("X-Correlation-Id", requestId);

  if (!SAFE_METHODS.has(method)) {
    if (!headers.has("Idempotency-Key")) {
      headers.set("Idempotency-Key", globalThis.crypto.randomUUID());
    }
    headers.set("X-Ondar-CSRF", await ensureBffCsrfToken());
  }

  const requestInit: RequestInit = {
    ...init,
    method,
    headers,
    credentials: "same-origin",
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
  };

  let request: Request;
  try {
    request = new Request(target.toString(), requestInit);
  } catch {
    return fetch(target.toString(), requestInit);
  }
  let retryRequest: Request | null = null;
  try {
    retryRequest = request.clone();
  } catch {
    // Non-cloneable bodies remain supported, but are never replayed
    // automatically after an authentication response.
  }

  const response = await fetch(request);
  if (!retryRequest || !(await isAuthenticationExpired(response))) {
    return response;
  }

  let csrfToken: string;
  try {
    csrfToken = await ensureBffCsrfToken();
  } catch {
    return response;
  }

  let refreshResponse: Response;
  try {
    refreshResponse = await fetch("/api/bff/auth/refresh", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "X-Ondar-CSRF": csrfToken,
      },
      credentials: "same-origin",
      mode: "same-origin",
      redirect: "error",
      cache: "no-store",
    });
  } catch {
    throw new BffBrowserRequestError();
  }

  if (refreshResponse.status !== 204) return refreshResponse;
  try {
    return await fetch(retryRequest);
  } catch {
    throw new BffBrowserRequestError();
  }
}

async function isAuthenticationExpired(response: Response): Promise<boolean> {
  if (
    response.status !== 401 ||
    !response.headers.get("content-type")?.toLowerCase().includes("application/json")
  ) {
    return false;
  }
  try {
    const payload: unknown = await response.clone().json();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const detail = (payload as Record<string, unknown>).detail;
    return (
      detail !== null &&
      typeof detail === "object" &&
      !Array.isArray(detail) &&
      (detail as Record<string, unknown>).code === "AUTHENTICATION_EXPIRED"
    );
  } catch {
    return false;
  }
}

export async function logoutBffSession(): Promise<Response> {
  const csrfToken = await ensureBffCsrfToken();
  try {
    return await fetch("/api/bff/auth/logout", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "X-Ondar-CSRF": csrfToken,
      },
      credentials: "same-origin",
      mode: "same-origin",
      redirect: "error",
      cache: "no-store",
    });
  } catch {
    throw new BffBrowserRequestError();
  }
}
