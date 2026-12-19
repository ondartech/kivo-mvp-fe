import { describe, expect, it, vi } from "vitest";

import {
  clearBffSessionCookie,
  issueBffSessionCookie,
  readBffSessionCookie,
} from "@/lib/server/bff/session-cookie";
import {
  BFF_SESSION_COOKIE_NAME,
  createBffSessionHandle,
} from "@/lib/server/bff/session-contract";

describe("BFF browser session cookie adapter", () => {
  it("reads only a canonical opaque session handle", () => {
    const handle = createBffSessionHandle();
    expect(
      readBffSessionCookie({ cookies: { get: () => ({ value: handle }) } }),
    ).toBe(handle);
    expect(
      readBffSessionCookie({ cookies: { get: () => ({ value: "invalid" }) } }),
    ).toBeNull();
    expect(readBffSessionCookie({ cookies: { get: () => undefined } })).toBeNull();
  });

  it("issues a host-only cookie bounded by the effective session expiry", () => {
    const set = vi.fn();
    const response = { cookies: { set } };
    const handle = createBffSessionHandle();

    issueBffSessionCookie(
      response,
      handle,
      "2026-12-19T10:30:00.000Z",
      Date.parse("2026-12-19T10:00:00.000Z"),
    );

    expect(set).toHaveBeenCalledWith(
      BFF_SESSION_COOKIE_NAME,
      handle,
      {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        maxAge: 1800,
      },
    );
  });

  it("refuses malformed handles and expired session cookies", () => {
    const response = { cookies: { set: vi.fn() } };
    expect(() =>
      issueBffSessionCookie(response, "invalid", "2026-12-19T10:30:00.000Z"),
    ).toThrow("Invalid BFF session handle");
    expect(() =>
      issueBffSessionCookie(
        response,
        createBffSessionHandle(),
        "2026-12-19T09:00:00.000Z",
        Date.parse("2026-12-19T10:00:00.000Z"),
      ),
    ).toThrow("outside the approved bound");
    expect(response.cookies.set).not.toHaveBeenCalled();
  });

  it("clears the same host-only cookie attributes", () => {
    const set = vi.fn();
    clearBffSessionCookie({ cookies: { set } });
    expect(set).toHaveBeenCalledWith(
      BFF_SESSION_COOKIE_NAME,
      "",
      {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
        maxAge: 0,
      },
    );
  });
});
