import type { BffOAuthProvider } from "@/lib/server/bff/oauth-flow";

export type BffAccountLinkStart = {
  authorization_url: string;
  state: string;
  code_verifier: string;
};

export type BffAccountLinkCoreClient = {
  startGoogleLink(accessToken: string, redirectUri: string): Promise<BffAccountLinkStart>;
  completeGoogleLink(input: {
    accessToken: string;
    password: string;
    code: string;
    state: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<{ message: string }>;
  startMicrosoftLink(accessToken: string, redirectUri: string): Promise<BffAccountLinkStart>;
  completeMicrosoftLink(input: {
    accessToken: string;
    code: string;
    state: string;
    codeVerifier: string;
  }): Promise<{ message: string }>;
};

type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;
type Options = { baseUrl: string; fetch?: FetchLike; timeoutMs?: number };
const MAX_RESPONSE_BYTES = 32 * 1024;

export class BffAccountLinkCoreClientError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status = 503, code = "ACCOUNT_LINK_UNAVAILABLE") {
    super("Core account-link operation is temporarily unavailable");
    this.name = "BffAccountLinkCoreClientError";
    this.status = status >= 400 && status <= 599 ? status : 503;
    this.code = /^[A-Z0-9_]{1,96}$/.test(code) ? code : "ACCOUNT_LINK_UNAVAILABLE";
  }
}

function bounded(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

function baseUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new BffAccountLinkCoreClientError(); }
  const localHttp = url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if ((url.protocol !== "https:" && !localHttp) || url.username || url.password ||
      (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new BffAccountLinkCoreClientError();
  }
  url.pathname = "";
  return url;
}

async function readError(response: Response): Promise<BffAccountLinkCoreClientError> {
  try {
    const payload = await readJson(response);
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const root = payload as Record<string, unknown>;
      const detail = root.detail && typeof root.detail === "object" && !Array.isArray(root.detail)
        ? root.detail as Record<string, unknown>
        : root.error && typeof root.error === "object" && !Array.isArray(root.error)
          ? root.error as Record<string, unknown>
          : {};
      const code = typeof detail.code === "string" && /^[A-Z0-9_]{1,96}$/.test(detail.code)
        ? detail.code : "ACCOUNT_LINK_UNAVAILABLE";
      return new BffAccountLinkCoreClientError(response.status, code);
    }
  } catch {
    // Error bodies are bounded and parsed only for a safe machine code.
  }
  try { await response.body?.cancel(); } catch { /* no retry */ }
  return new BffAccountLinkCoreClientError(response.status);
}

async function readJson(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const declared = response.headers.get("content-length");
  if (
    contentType !== "application/json" ||
    (declared !== null && (
      !/^\d+$/.test(declared) ||
      !Number.isSafeInteger(Number(declared)) ||
      Number(declared) > MAX_RESPONSE_BYTES
    ))
  ) {
    try { await response.body?.cancel(); } catch { /* reject malformed Core response */ }
    throw new BffAccountLinkCoreClientError();
  }
  if (!response.body) throw new BffAccountLinkCoreClientError();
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
        throw new BffAccountLinkCoreClientError();
      }
      chunks.push(part.value);
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new BffAccountLinkCoreClientError();
  } finally {
    bytes?.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

function parseStart(value: unknown): BffAccountLinkStart {
  if (!value || typeof value !== "object") throw new BffAccountLinkCoreClientError();
  const item = value as Record<string, unknown>;
  if (!bounded(item.authorization_url, 1, 8192) ||
      !bounded(item.state, 32, 512) ||
      !bounded(item.code_verifier, 43, 128)) {
    throw new BffAccountLinkCoreClientError();
  }
  return {
    authorization_url: item.authorization_url,
    state: item.state,
    code_verifier: item.code_verifier,
  };
}

function parseMessage(value: unknown): { message: string } {
  if (!value || typeof value !== "object") throw new BffAccountLinkCoreClientError();
  const message = (value as Record<string, unknown>).message;
  if (!bounded(message, 1, 240)) throw new BffAccountLinkCoreClientError();
  return { message };
}

/** Server-only adapter for Core's existing authenticated identity-link APIs. */
export function createBffAccountLinkCoreClient(options: Options): BffAccountLinkCoreClient {
  const origin = baseUrl(options.baseUrl);
  const requestFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000) {
    throw new BffAccountLinkCoreClientError();
  }

  async function request(path: string, method: "GET" | "POST", bearer?: string,
    body?: Record<string, string>): Promise<unknown> {
    const headers = new Headers({ Accept: "application/json" });
    if (bearer) {
      if (!bounded(bearer, 1, 16_384)) throw new BffAccountLinkCoreClientError();
      headers.set("Authorization", `Bearer ${bearer}`);
    }
    let requestBody: Buffer | null = null;
    if (body) {
      headers.set("Content-Type", "application/json");
      requestBody = Buffer.from(JSON.stringify(body), "utf8");
    }
    let response: Response;
    try {
      response = await requestFetch(new URL(path, origin), {
        method, headers, ...(requestBody ? { body: requestBody } : {}),
        cache: "no-store", credentials: "omit", redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      requestBody?.fill(0);
      throw new BffAccountLinkCoreClientError();
    }
    requestBody?.fill(0);
    if (!response.ok) throw await readError(response);
    return readJson(response);
  }

  return Object.freeze({
    async startGoogleLink(accessToken, redirectUri) {
      if (!bounded(accessToken, 1, 16_384) || !bounded(redirectUri, 1, 2048)) {
        throw new BffAccountLinkCoreClientError();
      }
      return parseStart(await request(
        `/api/v1/auth/google/link/start?redirect_uri=${encodeURIComponent(redirectUri)}`,
        "GET", accessToken,
      ));
    },
    async completeGoogleLink(input) {
      if (!bounded(input.password, 8, 128) || !bounded(input.code, 1, 4096) ||
          !bounded(input.state, 32, 512) || !bounded(input.codeVerifier, 43, 128) ||
          !bounded(input.redirectUri, 1, 2048)) throw new BffAccountLinkCoreClientError();
      return parseMessage(await request("/api/v1/auth/google/link", "POST", input.accessToken, {
        password: input.password, code: input.code, state: input.state,
        code_verifier: input.codeVerifier, redirect_uri: input.redirectUri,
      }));
    },
    async startMicrosoftLink(accessToken, redirectUri) {
      if (!bounded(accessToken, 1, 16_384) || !bounded(redirectUri, 1, 2048)) {
        throw new BffAccountLinkCoreClientError();
      }
      return parseStart(await request(
        `/api/v1/auth/microsoft/link/start?redirect_uri=${encodeURIComponent(redirectUri)}`,
        "GET", accessToken,
      ));
    },
    async completeMicrosoftLink(input) {
      if (!bounded(input.code, 1, 4096) || !bounded(input.state, 32, 512) ||
          !bounded(input.codeVerifier, 43, 128)) throw new BffAccountLinkCoreClientError();
      return parseMessage(await request("/api/v1/auth/microsoft/link", "POST", input.accessToken, {
        code: input.code, state: input.state, code_verifier: input.codeVerifier,
      }));
    },
  });
}
