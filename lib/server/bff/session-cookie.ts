import {
  BFF_SESSION_COOKIE_NAME,
  bffSessionCookieClearOptions,
  bffSessionCookieMaxAge,
  bffSessionCookieOptions,
  isCanonicalBffSessionHandle,
} from "@/lib/server/bff/session-contract";

type BffCookieRequest = {
  cookies: {
    get(name: string): { value: string } | undefined;
  };
};

type BffCookieResponse = {
  cookies: {
    set(
      name: string,
      value: string,
      options: ReturnType<typeof bffSessionCookieOptions>,
    ): unknown;
  };
};

/** Read only the opaque BFF locator; never interpret it as identity or authority. */
export function readBffSessionCookie(
  request: BffCookieRequest,
): string | null {
  const value = request.cookies.get(BFF_SESSION_COOKIE_NAME)?.value;
  if (!value || value.length > 128 || !isCanonicalBffSessionHandle(value)) {
    return null;
  }
  return value;
}

/** Attach the host-only cookie using the effective immutable session expiry. */
export function issueBffSessionCookie(
  response: BffCookieResponse,
  handle: string,
  absoluteExpiresAt: string,
  nowMs = Date.now(),
): void {
  if (!isCanonicalBffSessionHandle(handle)) {
    throw new Error("Invalid BFF session handle");
  }

  const maxAge = bffSessionCookieMaxAge(absoluteExpiresAt, nowMs);
  response.cookies.set(
    BFF_SESSION_COOKIE_NAME,
    handle,
    bffSessionCookieOptions(maxAge),
  );
}

/** Clear the browser locator; callers must revoke the durable record first. */
export function clearBffSessionCookie(response: BffCookieResponse): void {
  response.cookies.set(
    BFF_SESSION_COOKIE_NAME,
    "",
    bffSessionCookieClearOptions(),
  );
}
