import "server-only";

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const BFF_CSRF_COOKIE_NAME = "__Host-ondar_csrf";
export const BFF_CSRF_TTL_SECONDS = 7 * 24 * 60 * 60;

const TOKEN_BYTES = 72;
const TIMESTAMP_BYTES = 8;
const NONCE_BYTES = 32;
const MAC_BYTES = 32;
const CLOCK_SKEW_SECONDS = 30;
const PURPOSE = "ondar-bff-csrf:v1";

export class BffCsrfTokenError extends Error {
  constructor() {
    super("BFF request verification failed");
    this.name = "BffCsrfTokenError";
  }
}

function validKey(key: Uint8Array): boolean {
  return key instanceof Uint8Array && key.byteLength >= 32;
}

function validSessionId(sessionId: string): boolean {
  return typeof sessionId === "string" && sessionId.length >= 1 && sessionId.length <= 64;
}

function macInput(sessionId: string, timestamp: Buffer, nonce: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(PURPOSE, "utf8"),
    Buffer.from([0]),
    Buffer.from(sessionId, "utf8"),
    Buffer.from([0]),
    timestamp,
    nonce,
  ]);
}

function decodeCanonicalToken(value: string): Buffer {
  if (
    typeof value !== "string" ||
    value.length !== 96 ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new BffCsrfTokenError();
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.byteLength !== TOKEN_BYTES || decoded.toString("base64url") !== value) {
    throw new BffCsrfTokenError();
  }
  return decoded;
}

/**
 * Creates a stateless synchronizer token bound to the durable BFF session ID.
 * The browser-readable cookie is not an authentication credential; the
 * HttpOnly session cookie remains the only session locator.
 */
export function createBffCsrfToken(
  sessionId: string,
  key: Uint8Array,
  nowMs = Date.now(),
): string {
  if (
    !validSessionId(sessionId) ||
    !validKey(key) ||
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0
  ) {
    throw new BffCsrfTokenError();
  }

  const timestamp = Buffer.alloc(TIMESTAMP_BYTES);
  timestamp.writeBigUInt64BE(BigInt(Math.floor(nowMs / 1000)));
  const nonce = randomBytes(NONCE_BYTES);
  const mac = createHmac("sha256", key)
    .update(macInput(sessionId, timestamp, nonce))
    .digest();
  return Buffer.concat([timestamp, nonce, mac]).toString("base64url");
}

/** Require exact cookie/header equality and verify the session-bound MAC. */
export function verifyBffCsrfToken(
  cookieValue: string | null | undefined,
  headerValue: string | null | undefined,
  sessionId: string,
  key: Uint8Array,
  nowMs = Date.now(),
): boolean {
  try {
    if (
      typeof cookieValue !== "string" ||
      typeof headerValue !== "string" ||
      cookieValue.length !== headerValue.length ||
      cookieValue.length > 128 ||
      !validSessionId(sessionId) ||
      !validKey(key) ||
      !Number.isSafeInteger(nowMs) ||
      nowMs < 0
    ) {
      return false;
    }

    const cookieBytes = Buffer.from(cookieValue, "utf8");
    const headerBytes = Buffer.from(headerValue, "utf8");
    if (!timingSafeEqual(cookieBytes, headerBytes)) return false;

    const decoded = decodeCanonicalToken(cookieValue);
    const timestamp = decoded.subarray(0, TIMESTAMP_BYTES);
    const nonce = decoded.subarray(TIMESTAMP_BYTES, TIMESTAMP_BYTES + NONCE_BYTES);
    const suppliedMac = decoded.subarray(TIMESTAMP_BYTES + NONCE_BYTES);
    const issuedAt = Number(timestamp.readBigUInt64BE(0));
    const nowSeconds = Math.floor(nowMs / 1000);

    if (
      !Number.isSafeInteger(issuedAt) ||
      issuedAt > nowSeconds + CLOCK_SKEW_SECONDS ||
      nowSeconds - issuedAt > BFF_CSRF_TTL_SECONDS
    ) {
      return false;
    }

    const expectedMac = createHmac("sha256", key)
      .update(macInput(sessionId, timestamp, nonce))
      .digest();
    return timingSafeEqual(suppliedMac, expectedMac);
  } catch {
    return false;
  }
}

/** Host-only, Secure, SameSite=Lax; intentionally readable for header echo. */
export function bffCsrfSetCookieHeader(token: string): string {
  decodeCanonicalToken(token);
  return [
    `${BFF_CSRF_COOKIE_NAME}=${token}`,
    "Path=/",
    `Max-Age=${BFF_CSRF_TTL_SECONDS}`,
    "SameSite=Lax",
    "Secure",
  ].join("; ");
}

/** Clear the readable anti-CSRF cookie after durable session revocation. */
export function bffCsrfClearCookieHeader(): string {
  return [
    `${BFF_CSRF_COOKIE_NAME}=`,
    "Path=/",
    "Max-Age=0",
    "SameSite=Lax",
    "Secure",
  ].join("; ");
}
