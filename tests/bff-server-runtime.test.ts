import { describe, expect, it, vi } from "vitest";

import { createBffServerRuntime } from "@/lib/server/bff/server-runtime";

const KEY_ID = "runtime-key-v1";
const CREDENTIAL_KEY = new Uint8Array(32).fill(5);
const OAUTH_KEY = new Uint8Array(32).fill(6);

describe("BFF server runtime composition", () => {
  it("composes the durable Core session adapter, credential protector and OAuth handlers", () => {
    const runtime = createBffServerRuntime({
      coreBaseUrl: "https://api.getondar.com",
      callbackUris: {
        google: "https://app.getondar.com/api/auth/callback/google",
        microsoft: "https://app.getondar.com/api/auth/callback/microsoft",
      },
      accountLinkCallbackUris: {
        google: "https://app.getondar.com/api/bff/account-link/google/callback",
        microsoft: "https://app.getondar.com/api/bff/account-link/microsoft/callback",
      },
      lookupKey: new Uint8Array(32).fill(3),
      csrfKey: new Uint8Array(32).fill(4),
      allowedOrigins: ["https://app.getondar.com"],
      workloadTokenProvider: {
        issueAccessToken: vi.fn(async () => "signed-workload-jwt"),
      },
      credentialProtection: {
        activeKeyId: KEY_ID,
        keys: new Map([[KEY_ID, CREDENTIAL_KEY]]),
      },
      oauthTransactionProtection: {
        activeKeyId: KEY_ID,
        keys: new Map([[KEY_ID, OAUTH_KEY]]),
      },
    });

    expect(typeof runtime.sessions.createSession).toBe("function");
    expect(typeof runtime.sessions.resolveSession).toBe("function");
    expect(typeof runtime.sessions.touchSession).toBe("function");
    expect(typeof runtime.sessions.revokeSession).toBe("function");
    expect(typeof runtime.sessions.dispatch).toBe("function");
    expect(typeof runtime.oauth.start).toBe("function");
    expect(typeof runtime.oauth.callback).toBe("function");
    expect(typeof runtime.accountLink.start).toBe("function");
    expect(typeof runtime.accountLink.callback).toBe("function");
    expect(typeof runtime.accountLink.completeGoogle).toBe("function");
    expect(typeof runtime.proxy.csrf).toBe("function");
    expect(typeof runtime.auth.refresh).toBe("function");
    expect(typeof runtime.auth.logout).toBe("function");
    expect(typeof runtime.proxy.handle).toBe("function");
  });

  it("rejects incomplete lookup-key configuration without a local fallback", () => {
    expect(() => createBffServerRuntime({
      coreBaseUrl: "https://api.getondar.com",
      callbackUris: {
        google: "https://app.getondar.com/api/auth/callback/google",
        microsoft: "https://app.getondar.com/api/auth/callback/microsoft",
      },
      accountLinkCallbackUris: {
        google: "https://app.getondar.com/api/bff/account-link/google/callback",
        microsoft: "https://app.getondar.com/api/bff/account-link/microsoft/callback",
      },
      lookupKey: new Uint8Array(16),
      workloadTokenProvider: {
        issueAccessToken: vi.fn(async () => "signed-workload-jwt"),
      },
      credentialProtection: {
        activeKeyId: KEY_ID,
        keys: new Map([[KEY_ID, CREDENTIAL_KEY]]),
      },
      oauthTransactionProtection: {
        activeKeyId: KEY_ID,
        keys: new Map([[KEY_ID, OAUTH_KEY]]),
      },
    })).toThrow("BFF server runtime dependencies are incomplete");
  });
  it("rejects reuse of the session lookup key as the CSRF key", () => {
    const shared = new Uint8Array(32).fill(8);
    expect(() => createBffServerRuntime({
      coreBaseUrl: "https://api.getondar.com",
      callbackUris: {
        google: "https://app.getondar.com/api/auth/callback/google",
        microsoft: "https://app.getondar.com/api/auth/callback/microsoft",
      },
      accountLinkCallbackUris: {
        google: "https://app.getondar.com/api/bff/account-link/google/callback",
        microsoft: "https://app.getondar.com/api/bff/account-link/microsoft/callback",
      },
      lookupKey: shared,
      csrfKey: new Uint8Array(shared),
      allowedOrigins: ["https://app.getondar.com"],
      workloadTokenProvider: {
        issueAccessToken: vi.fn(async () => "signed-workload-jwt"),
      },
      credentialProtection: {
        activeKeyId: KEY_ID,
        keys: new Map([[KEY_ID, CREDENTIAL_KEY]]),
      },
      oauthTransactionProtection: {
        activeKeyId: KEY_ID,
        keys: new Map([[KEY_ID, OAUTH_KEY]]),
      },
    })).toThrow("BFF server runtime key material must be independent");
  });

});
