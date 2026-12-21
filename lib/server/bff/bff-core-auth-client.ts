import type { BffWorkloadTokenProvider } from "@/lib/server/bff/bff-core-session-client";

export type BffCoreRefreshFailureKind =
  | "PRE_DISPATCH"
  | "RETRYABLE"
  | "INVALID"
  | "AMBIGUOUS";

export class BffCoreRefreshError extends Error {
  constructor(
    readonly kind: BffCoreRefreshFailureKind,
    readonly retryAfterSeconds: number | null = null,
    readonly httpStatus: 429 | 503 | null = null,
  ) {
    super("Core credential refresh did not complete");
    this.name = "BffCoreRefreshError";
  }
}

export type BffCoreRefreshResult = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
};

type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

export type BffCoreAuthClient = {
  refresh(refreshToken: string): Promise<BffCoreRefreshResult>;
};

type ClientOptions = {
  baseUrl: string;
  tokenProvider: BffWorkloadTokenProvider;
  fetch?: FetchLike;
  timeoutMs?: number;
};

const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBoundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

function validateBaseUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BffCoreRefreshError("PRE_DISPATCH");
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
    throw new BffCoreRefreshError("PRE_DISPATCH");
  }
  url.pathname = "";
  return url;
}

async function readBoundedJson(response: Response): Promise<unknown | null> {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && (
    !/^\d+$/.test(declaredLength) ||
    !Number.isSafeInteger(Number(declaredLength)) ||
    Number(declaredLength) > MAX_RESPONSE_BYTES
  )) {
    throw new BffCoreRefreshError("AMBIGUOUS");
  }
  if (!response.body) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes: Uint8Array | null = null;
  let total = 0;
  try {
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          try { await reader.cancel(); } catch { /* bounded response failure */ }
          throw new BffCoreRefreshError("AMBIGUOUS");
        }
        chunks.push(part.value);
      }
    } catch (error) {
      if (error instanceof BffCoreRefreshError) throw error;
      throw new BffCoreRefreshError("AMBIGUOUS");
    }

    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    } catch {
      return null;
    }
  } finally {
    bytes?.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

function errorCode(value: unknown): string | null {
  if (!isObject(value) || !isObject(value.detail)) return null;
  return typeof value.detail.code === "string" ? value.detail.code : null;
}

function retryAfter(response: Response, payload: unknown): number {
  const header = response.headers.get("retry-after");
  const headerValue = header && /^\d{1,3}$/.test(header) ? Number(header) : NaN;
  if (Number.isSafeInteger(headerValue) && headerValue >= 1 && headerValue <= 300) {
    return headerValue;
  }
  if (
    isObject(payload) &&
    isObject(payload.detail) &&
    Number.isSafeInteger(payload.detail.retry_after_seconds) &&
    (payload.detail.retry_after_seconds as number) >= 1 &&
    (payload.detail.retry_after_seconds as number) <= 300
  ) {
    return payload.detail.retry_after_seconds as number;
  }
  return 1;
}

function parseRefreshResult(value: unknown): BffCoreRefreshResult {
  if (
    !isObject(value) ||
    Object.keys(value).length !== 3 ||
    !Object.hasOwn(value, "access_token") ||
    !Object.hasOwn(value, "refresh_token") ||
    !Object.hasOwn(value, "expires_in") ||
    !isBoundedString(value.access_token, 1, 16_384) ||
    !isBoundedString(value.refresh_token, 43, 128) ||
    !Number.isSafeInteger(value.expires_in) ||
    (value.expires_in as number) < 1 ||
    (value.expires_in as number) > 900
  ) {
    throw new BffCoreRefreshError("AMBIGUOUS");
  }
  return {
    accessToken: value.access_token,
    refreshToken: value.refresh_token,
    expiresIn: value.expires_in as number,
  };
}

/**
 * Calls only Core's dedicated BFF refresh endpoint. The refresh credential
 * never leaves the server. Network/response ambiguity is never retried.
 */
export function createBffCoreAuthClient(options: ClientOptions): {
  refresh(refreshToken: string): Promise<BffCoreRefreshResult>;
} {
  if (
    !options ||
    !options.tokenProvider ||
    typeof options.tokenProvider.issueAccessToken !== "function"
  ) {
    throw new BffCoreRefreshError("PRE_DISPATCH");
  }
  const baseUrl = validateBaseUrl(options.baseUrl);
  const requestFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000) {
    throw new BffCoreRefreshError("PRE_DISPATCH");
  }

  return Object.freeze({
    async refresh(refreshToken: string): Promise<BffCoreRefreshResult> {
      if (!isBoundedString(refreshToken, 43, 128)) {
        throw new BffCoreRefreshError("PRE_DISPATCH");
      }

      let workloadToken: string;
      try {
        workloadToken = await options.tokenProvider.issueAccessToken("auth.refresh.for_bff");
      } catch {
        throw new BffCoreRefreshError("PRE_DISPATCH");
      }
      if (!isBoundedString(workloadToken, 1, 16_384)) {
        throw new BffCoreRefreshError("PRE_DISPATCH");
      }

      const body = Buffer.from(JSON.stringify({ refresh_token: refreshToken }), "utf8");
      let response: Response;
      try {
        response = await requestFetch(new URL("/api/v1/bff/auth/refresh", baseUrl), {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Bearer ${workloadToken}`,
          },
          body,
          cache: "no-store",
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        body.fill(0);
        throw new BffCoreRefreshError("AMBIGUOUS");
      }
      body.fill(0);

      if (response.status === 200) {
        const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
        if (contentType !== "application/json") {
          try { await response.body?.cancel(); } catch { /* preserve ambiguous outcome */ }
          throw new BffCoreRefreshError("AMBIGUOUS");
        }
        return parseRefreshResult(await readBoundedJson(response));
      }

      const payload = await readBoundedJson(response);
      if (response.status === 429) {
        throw new BffCoreRefreshError("RETRYABLE", retryAfter(response, payload), 429);
      }
      if (response.status === 503 && errorCode(payload) === "AUTH_ADMISSION_UNAVAILABLE") {
        throw new BffCoreRefreshError("RETRYABLE", retryAfter(response, payload), 503);
      }
      if (response.status === 401 && errorCode(payload) === "INVALID_REFRESH_TOKEN") {
        throw new BffCoreRefreshError("INVALID");
      }
      throw new BffCoreRefreshError("AMBIGUOUS");
    },
  });
}
