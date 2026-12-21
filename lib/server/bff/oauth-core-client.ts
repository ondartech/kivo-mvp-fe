import type {
  BffOAuthCoreClient,
  BffOAuthLoginResult,
  BffOAuthProvider,
  BffOAuthStartResult,
} from "@/lib/server/bff/oauth-flow";

export class BffOAuthCoreClientError extends Error {
  readonly code: "ACCOUNT_LINK_REQUIRED" | "CORE_UNAVAILABLE";

  constructor(code: "ACCOUNT_LINK_REQUIRED" | "CORE_UNAVAILABLE" = "CORE_UNAVAILABLE") {
    super(code);
    this.name = "BffOAuthCoreClientError";
    this.code = code;
  }
}

type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

type CoreClientOptions = {
  baseUrl: string;
  fetch?: FetchLike;
  timeoutMs?: number;
};

const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

function validateBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BffOAuthCoreClientError();
  }
  const localHttp =
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (
    (url.protocol !== "https:" && !localHttp) ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    throw new BffOAuthCoreClientError();
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  return url;
}

function boundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

async function readJson(response: Response): Promise<unknown> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null) {
    const parsedLength = Number(declaredLength);
    if (
      !Number.isSafeInteger(parsedLength) ||
      parsedLength < 0 ||
      parsedLength > MAX_RESPONSE_BYTES
    ) {
      throw new BffOAuthCoreClientError();
    }
  }
  if (!response.body) throw new BffOAuthCoreClientError();

  const chunks: Uint8Array[] = [];
  let bytes: Uint8Array | null = null;
  let total = 0;
  try {
    const reader = response.body.getReader();
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        try { await reader.cancel(); } catch { /* bounded response failure */ }
        throw new BffOAuthCoreClientError();
      }
      chunks.push(part.value);
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new BffOAuthCoreClientError();
  } finally {
    bytes?.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

function errorCode(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const root = payload as Record<string, unknown>;
  const detail = root.detail;
  if (detail && typeof detail === "object" && "code" in detail) {
    const code = (detail as Record<string, unknown>).code;
    return typeof code === "string" ? code : undefined;
  }
  const error = root.error;
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as Record<string, unknown>).code;
    return typeof code === "string" ? code : undefined;
  }
  return typeof root.code === "string" ? root.code : undefined;
}

function validateStartResult(value: unknown): BffOAuthStartResult {
  if (!value || typeof value !== "object") throw new BffOAuthCoreClientError();
  const result = value as Record<string, unknown>;
  if (
    !boundedString(result.authorization_url, 1, 8192) ||
    !boundedString(result.state, 32, 512) ||
    !boundedString(result.code_verifier, 43, 128)
  ) {
    throw new BffOAuthCoreClientError();
  }
  return {
    authorization_url: result.authorization_url,
    state: result.state,
    code_verifier: result.code_verifier,
  };
}

function validateLoginResult(value: unknown): BffOAuthLoginResult {
  if (!value || typeof value !== "object") throw new BffOAuthCoreClientError();
  const result = value as Record<string, unknown>;
  const user = result.user;
  const memberships = result.memberships;
  if (
    !boundedString(result.access_token, 1, 16384) ||
    !boundedString(result.refresh_token, 43, 128) ||
    !Number.isSafeInteger(result.expires_in) ||
    (result.expires_in as number) < 1 ||
    (result.expires_in as number) > 3600 ||
    !user ||
    typeof user !== "object" ||
    !boundedString((user as Record<string, unknown>).id, 1, 128) ||
    !boundedString((user as Record<string, unknown>).email, 3, 320) ||
    !Array.isArray(memberships) ||
    memberships.length > 256
  ) {
    throw new BffOAuthCoreClientError();
  }

  const normalizedMemberships = memberships.map((membership) => {
    if (!membership || typeof membership !== "object") throw new BffOAuthCoreClientError();
    const item = membership as Record<string, unknown>;
    if (
      !boundedString(item.organization_id, 1, 128) ||
      !boundedString(item.role, 1, 64) ||
      !boundedString(item.status, 1, 32)
    ) {
      throw new BffOAuthCoreClientError();
    }
    return {
      organization_id: item.organization_id,
      role: item.role,
      status: item.status,
    };
  });

  return {
    access_token: result.access_token,
    refresh_token: result.refresh_token,
    expires_in: result.expires_in as number,
    user: {
      id: (user as Record<string, unknown>).id as string,
      email: (user as Record<string, unknown>).email as string,
    },
    memberships: normalizedMemberships,
  };
}

/**
 * Server-only adapter for the existing public Core OAuth endpoints.
 * It never retries one-time code exchanges and never returns raw Core errors.
 */
export function createBffOAuthCoreClient(options: CoreClientOptions): BffOAuthCoreClient {
  const baseUrl = validateBaseUrl(options.baseUrl);
  const requestFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000) {
    throw new BffOAuthCoreClientError();
  }

  async function request(
    path: string,
    init: RequestInit,
    bearerToken?: string,
  ): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (init.body !== undefined) headers.set("Content-Type", "application/json");
    if (bearerToken) headers.set("Authorization", `Bearer ${bearerToken}`);

    const requestBody = typeof init.body === "string"
      ? Buffer.from(init.body, "utf8")
      : null;
    let response: Response;
    try {
      response = await requestFetch(new URL(path, baseUrl), {
        ...init,
        ...(requestBody ? { body: requestBody } : {}),
        headers,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      requestBody?.fill(0);
      throw new BffOAuthCoreClientError();
    }
    requestBody?.fill(0);

    if (response.status === 204) {
      if (!response.ok) throw new BffOAuthCoreClientError();
      return undefined;
    }

    let payload: unknown;
    try {
      payload = await readJson(response);
    } catch {
      throw new BffOAuthCoreClientError();
    }
    if (!response.ok) {
      if (errorCode(payload) === "ACCOUNT_LINK_REQUIRED") {
        throw new BffOAuthCoreClientError("ACCOUNT_LINK_REQUIRED");
      }
      throw new BffOAuthCoreClientError();
    }
    return payload;
  }

  return Object.freeze({
    async start(provider: BffOAuthProvider, redirectUri: string) {
      const path = provider === "google"
        ? `/api/v1/auth/google/start?redirect_uri=${encodeURIComponent(redirectUri)}`
        : "/api/v1/auth/microsoft/start";
      const payload = await request(path, { method: "GET" });
      return validateStartResult(payload);
    },

    async exchange(input) {
      const path = input.provider === "google"
        ? "/api/v1/auth/google/exchange"
        : "/api/v1/auth/microsoft/exchange";
      const body = input.provider === "google"
        ? {
            code: input.code,
            state: input.state,
            code_verifier: input.codeVerifier,
            redirect_uri: input.redirectUri,
          }
        : {
            code: input.code,
            state: input.state,
            code_verifier: input.codeVerifier,
          };
      return validateLoginResult(await request(path, {
        method: "POST",
        body: JSON.stringify(body),
      }));
    },

    async logout(input) {
      await request("/api/v1/auth/logout", {
        method: "POST",
        body: JSON.stringify({ refresh_token: input.refreshToken }),
      }, input.accessToken);
    },
  });
}
