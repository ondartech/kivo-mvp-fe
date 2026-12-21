import { describe, expect, it } from "vitest";

import {
  BFF_SESSION_ABSOLUTE_TTL_SECONDS,
  BFF_SESSION_COOKIE_NAME,
  BFF_SESSION_HANDLE_BYTES,
  bffSessionCookieClearOptions,
  bffSessionCookieOptions,
  bffSessionCookieMaxAge,
  isCanonicalBffSessionHandle,
  createBffSessionHandle,
  digestBffSessionHandle,
} from "@/lib/server/bff/session-contract";

describe("BFF server-side session contract", () => {
  it("creates opaque handles with 256 bits of CSPRNG entropy", () => {
    const first = createBffSessionHandle();
    const second = createBffSessionHandle();

    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(first, "base64url")).toHaveLength(BFF_SESSION_HANDLE_BYTES);
    expect(second).not.toBe(first);
  });

  it("accepts only canonical 256-bit base64url session handles", () => {
    expect(isCanonicalBffSessionHandle(createBffSessionHandle())).toBe(true);
    expect(isCanonicalBffSessionHandle("A".repeat(42))).toBe(false);
    expect(isCanonicalBffSessionHandle("!".repeat(43))).toBe(false);
  });

  it("uses a keyed digest rather than persisting the raw browser handle", () => {
    const handle = createBffSessionHandle();
    const key = Buffer.alloc(32, 0x6b);

    const digest = digestBffSessionHandle(handle, key);

    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toBe(handle);
    expect(digestBffSessionHandle(handle, key)).toBe(digest);
    expect(digestBffSessionHandle(handle, Buffer.alloc(32, 0x7a))).not.toBe(digest);
  });

  it("rejects malformed or non-canonical handles before lookup", () => {
    expect(() => digestBffSessionHandle("not-a-session", Buffer.alloc(32, 0x6b))).toThrow(
      "Invalid BFF session handle",
    );
    expect(() => digestBffSessionHandle("A".repeat(42), Buffer.alloc(32, 0x6b))).toThrow(
      "Invalid BFF session handle",
    );
  });

  it("requires a dedicated lookup key with at least 256 bits", () => {
    expect(() => digestBffSessionHandle(createBffSessionHandle(), Buffer.alloc(31, 0x6b))).toThrow(
      "at least 256 bits",
    );
  });

  it("defines a host-only HttpOnly Secure cookie bounded by the Core session lifetime", () => {
    const options = bffSessionCookieOptions();

    expect(BFF_SESSION_COOKIE_NAME).toBe("__Host-ondar_session");
    expect(options).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: BFF_SESSION_ABSOLUTE_TTL_SECONDS,
    });
    expect("domain" in options).toBe(false);
  });

  it("derives cookie max-age from the earlier absolute session expiry", () => {
    expect(
      bffSessionCookieMaxAge("2026-12-19T10:30:00.000Z", Date.parse("2026-12-19T10:00:00.000Z")),
    ).toBe(1800);
    expect(() =>
      bffSessionCookieMaxAge("2026-12-19T09:00:00.000Z", Date.parse("2026-12-19T10:00:00.000Z")),
    ).toThrow("outside the approved bound");
  });

  it("does not permit a cookie lifetime beyond the seven-day absolute bound", () => {
    expect(() =>
      bffSessionCookieOptions(BFF_SESSION_ABSOLUTE_TTL_SECONDS + 1),
    ).toThrow("outside the approved bound");
    expect(() => bffSessionCookieOptions(0)).toThrow("outside the approved bound");
  });

  it("clears the cookie with the same host-only security attributes", () => {
    expect(bffSessionCookieClearOptions()).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });
  });
});
