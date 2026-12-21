import { createAesGcmBffCredentialProtector } from "@/lib/server/bff/bff-credential-protector";
import { createBffCoreAuthClient } from "@/lib/server/bff/bff-core-auth-client";
import { createBffPasswordLoginCoreClient } from "@/lib/server/bff/bff-password-login-core-client";
import { createBffPasswordLoginRouteHandlers } from "@/lib/server/bff/bff-password-login-route-handlers";
import { createBffAuthRouteHandlers } from "@/lib/server/bff/bff-auth-route-handlers";
import {
  createBffCoreSessionClient,
  type BffWorkloadTokenProvider,
} from "@/lib/server/bff/bff-core-session-client";
import { createBffCoreProxy, type BffCoreProxy } from "@/lib/server/bff/core-proxy";
import { createBffOAuthCoreClient } from "@/lib/server/bff/oauth-core-client";
import { createBffAccountLinkCoreClient } from "@/lib/server/bff/bff-account-link-core-client";
import { createBffAccountLinkRouteHandlers } from "@/lib/server/bff/bff-account-link-route-handlers";
import { createBffOAuthRouteHandlers } from "@/lib/server/bff/oauth-route-handlers";
import { createAesGcmOAuthTransactionProtector } from "@/lib/server/bff/oauth-transaction-protector";
import type { BffOAuthProvider } from "@/lib/server/bff/oauth-flow";
import { createBffRuntime, type BffRuntime } from "@/lib/server/bff/runtime";

type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

function assertDistinctKeyMaterial(options: BffServerRuntimeOptions): void {
  const materials: Uint8Array[] = [options.lookupKey, options.csrfKey];
  for (const ring of [
    options.credentialProtection?.keys,
    options.oauthTransactionProtection?.keys,
  ]) {
    if (ring && typeof ring.values === "function") {
      for (const key of ring.values()) {
        if (key instanceof Uint8Array) materials.push(key);
      }
    }
  }

  const copies: Buffer[] = [];
  try {
    for (const material of materials) {
      if (!(material instanceof Uint8Array) || material.byteLength < 32) {
        throw new Error("BFF server runtime key material is invalid");
      }
      const copy = Buffer.from(material);
      if (copies.some((existing) => existing.equals(copy))) {
        copy.fill(0);
        throw new Error("BFF server runtime key material must be independent");
      }
      copies.push(copy);
    }
  } finally {
    for (const copy of copies) copy.fill(0);
  }
}

export type BffServerRuntimeOptions = {
  coreBaseUrl: string;
  callbackUris: Record<BffOAuthProvider, string>;
  accountLinkCallbackUris?: Record<BffOAuthProvider, string>;
  lookupKey: Uint8Array;
  csrfKey: Uint8Array;
  allowedOrigins: readonly string[];
  workloadTokenProvider: BffWorkloadTokenProvider;
  credentialProtection: {
    activeKeyId: string;
    keys: ReadonlyMap<string, Uint8Array>;
  };
  oauthTransactionProtection: {
    activeKeyId: string;
    keys: ReadonlyMap<string, Uint8Array>;
  };
  fetch?: FetchLike;
  timeoutMs?: number;
  maxProxyRequestBytes?: number;
  now?: () => Date;
};

/**
 * Explicit server composition for the browser BFF.
 *
 * All cryptographic key material, the Core workload token issuer, Core URL
 * and provider callback URIs are supplied by the host runtime. This module
 * reads no environment variables, creates no process-local persistence,
 * and does not mount routes or select an Azure-specific identity mechanism.
 */
export function createBffServerRuntime(options: BffServerRuntimeOptions): {
  sessions: BffRuntime;
  oauth: ReturnType<typeof createBffOAuthRouteHandlers>;
  auth: ReturnType<typeof createBffAuthRouteHandlers>;
  proxy: BffCoreProxy;
  passwordLogin: ReturnType<typeof createBffPasswordLoginRouteHandlers>;
  accountLinkCore: ReturnType<typeof createBffAccountLinkCoreClient>;
  accountLink: ReturnType<typeof createBffAccountLinkRouteHandlers>;
} {
  if (
    !options ||
    !(options.lookupKey instanceof Uint8Array) ||
    options.lookupKey.byteLength < 32 ||
    !(options.csrfKey instanceof Uint8Array) ||
    options.csrfKey.byteLength < 32 ||
    !Array.isArray(options.allowedOrigins) ||
    !options.workloadTokenProvider
  ) {
    throw new Error("BFF server runtime dependencies are incomplete");
  }

  assertDistinctKeyMaterial(options);

  const sessionStore = createBffCoreSessionClient({
    baseUrl: options.coreBaseUrl,
    tokenProvider: options.workloadTokenProvider,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  });
  const credentialProtector = createAesGcmBffCredentialProtector(
    options.credentialProtection,
  );
  const sessions = createBffRuntime({
    store: sessionStore,
    protector: credentialProtector,
    lookupKey: options.lookupKey,
    now: options.now,
    idleTtlSeconds: 604_800,
  });

  const oauthCore = createBffOAuthCoreClient({
    baseUrl: options.coreBaseUrl,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  });
  const accountLinkCore = createBffAccountLinkCoreClient({
    baseUrl: options.coreBaseUrl,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  });
  const transactionProtector = createAesGcmOAuthTransactionProtector(
    options.oauthTransactionProtection,
  );
  const coreAuth = createBffCoreAuthClient({
    baseUrl: options.coreBaseUrl,
    tokenProvider: options.workloadTokenProvider,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  });
  const auth = createBffAuthRouteHandlers({
    sessions,
    core: coreAuth,
    oauth: oauthCore,
    allowedOrigins: options.allowedOrigins,
    csrfKey: options.csrfKey,
    now: options.now ? () => options.now!().getTime() : undefined,
  });
  const passwordLogin = createBffPasswordLoginRouteHandlers({
    core: createBffPasswordLoginCoreClient({
      baseUrl: options.coreBaseUrl,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
    }),
    sessions,
    cleanup: oauthCore,
    allowedOrigins: options.allowedOrigins,
  });
  const proxy = createBffCoreProxy({
    coreBaseUrl: options.coreBaseUrl,
    sessions,
    allowedOrigins: options.allowedOrigins,
    csrfKey: options.csrfKey,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
    maxRequestBytes: options.maxProxyRequestBytes,
    now: options.now ? () => options.now!().getTime() : undefined,
  });

  const accountLink = createBffAccountLinkRouteHandlers({
    sessions,
    core: accountLinkCore,
    transactionProtector,
    callbackUris: options.accountLinkCallbackUris ?? { google: "", microsoft: "" },
    allowedOrigins: options.allowedOrigins,
    csrfKey: options.csrfKey,
    now: options.now ? () => options.now!().getTime() : undefined,
  });

  const oauth = createBffOAuthRouteHandlers({
    core: oauthCore,
    transactionProtector,
    sessions,
    callbackUris: options.callbackUris,
    now: options.now ? () => options.now!().getTime() : undefined,
  });

  return Object.freeze({ sessions, oauth, auth, proxy, passwordLogin, accountLinkCore, accountLink });
}
