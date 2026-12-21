import { describe, expect, it } from "vitest";

import {
  BFF_CSRF_COOKIE_NAME,
  createBffCsrfToken,
  verifyBffCsrfToken,
} from "@/lib/server/bff/csrf-protection";

const KEY = new Uint8Array(32).fill(7);
const SESSION_ID = "9c4b26f0-1c0d-4c5a-9f36-4a4e9d2a3c11";
const NOW = 1_797_000_000_000;

describe("BFF session-bound CSRF token", () => {
  it("creates a canonical browser-readable token bound to the session", () => {
    const token = createBffCsrfToken(SESSION_ID, KEY, NOW);

    expect(token).toMatch(/^[A-Za-z0-9_-]{96}$/);
    expect(BFF_CSRF_COOKIE_NAME).toBe("__Host-ondar_csrf");
    expect(verifyBffCsrfToken(token, token, SESSION_ID, KEY, NOW)).toBe(true);
  });

  it("rejects a token echoed in a different header value", () => {
    const token = createBffCsrfToken(SESSION_ID, KEY, NOW);

    expect(verifyBffCsrfToken(token, token + "x", SESSION_ID, KEY, NOW)).toBe(false);
  });

  it("rejects a token bound to another BFF session", () => {
    const token = createBffCsrfToken(SESSION_ID, KEY, NOW);

    expect(
      verifyBffCsrfToken(token, token, "another-session", KEY, NOW),
    ).toBe(false);
  });

  it("rejects a modified MAC and non-canonical token encoding", () => {
    const token = createBffCsrfToken(SESSION_ID, KEY, NOW);
    const modified = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");

    expect(verifyBffCsrfToken(modified, modified, SESSION_ID, KEY, NOW)).toBe(false);
    expect(verifyBffCsrfToken("not-a-token", "not-a-token", SESSION_ID, KEY, NOW)).toBe(false);
  });

  it("rejects expired and excessively future-dated tokens", () => {
    const token = createBffCsrfToken(SESSION_ID, KEY, NOW);

    expect(
      verifyBffCsrfToken(token, token, SESSION_ID, KEY, NOW + 7 * 86_400_000 + 1000),
    ).toBe(false);

    const future = createBffCsrfToken(SESSION_ID, KEY, NOW + 60_000);
    expect(verifyBffCsrfToken(future, future, SESSION_ID, KEY, NOW)).toBe(false);
  });

  it("fails closed when the CSRF key is missing or undersized", () => {
    expect(() => createBffCsrfToken(SESSION_ID, new Uint8Array(31), NOW)).toThrow();
    expect(
      verifyBffCsrfToken("x", "x", SESSION_ID, new Uint8Array(31), NOW),
    ).toBe(false);
  });
});
