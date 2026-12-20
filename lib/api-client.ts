"use client";

/**
 * Authenticated Core API boundary. Core API URLs are rewritten to the same-
 * origin BFF proxy; browser-readable access/refresh tokens are never loaded,
 * persisted or attached to requests.
 */
import { env } from "@/lib/env";
import { fetchWithBff } from "@/lib/bff-browser-client";

const CORE_API_ORIGIN = new URL(env.NEXT_PUBLIC_API_URL).origin;
const CORE_API_PREFIX = "/api/v1/";

function mergedHeaders(source: HeadersInit | undefined, overrides: HeadersInit | undefined): Headers {
  const headers = new Headers(source);
  new Headers(overrides).forEach((value, key) => headers.set(key, value));
  headers.delete("Authorization");
  headers.delete("Cookie");
  return headers;
}

async function normalizeRequest(
  input: RequestInfo | URL,
  init: RequestInit,
): Promise<{ url: URL; init: RequestInit }> {
  if (input instanceof Request) {
    const source = input.clone();
    const method = (init.method ?? source.method).toUpperCase();
    const headers = mergedHeaders(source.headers, init.headers);
    const body =
      init.body !== undefined
        ? init.body
        : method === "GET" || method === "HEAD"
          ? undefined
          : await source.arrayBuffer();
    return {
      url: new URL(source.url),
      init: { ...init, method, headers, body },
    };
  }
  const raw = input.toString();
  const baseOrigin =
    typeof window !== "undefined" && raw.startsWith("/api/bff/core/")
      ? window.location.origin
      : CORE_API_ORIGIN;
  return {
    url: new URL(raw, baseOrigin),
    init: {
      ...init,
      method: (init.method ?? "GET").toUpperCase(),
      headers: mergedHeaders(init.headers, undefined),
    },
  };
}

export async function fetchWithAuth(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const normalized = await normalizeRequest(input, init);
  const { url, init: requestInit } = normalized;

  if (
    url.origin === CORE_API_ORIGIN &&
    url.pathname.startsWith(CORE_API_PREFIX)
  ) {
    const proxyPath =
      "/api/bff/core/" +
      url.pathname.slice(CORE_API_PREFIX.length) +
      url.search;
    return fetchWithBff(proxyPath, requestInit);
  }

  if (
    typeof window !== "undefined" &&
    url.origin === window.location.origin &&
    url.pathname.startsWith("/api/bff/core/")
  ) {
    return fetchWithBff(url, requestInit);
  }

  // Non-Core destinations never receive the BFF session cookie or a Bearer
  // credential. Public authentication challenge calls use their own boundary.
  return fetch(url.toString(), {
    ...requestInit,
    credentials: "omit",
  });
}

export const ApiClient = { fetch: fetchWithAuth };
