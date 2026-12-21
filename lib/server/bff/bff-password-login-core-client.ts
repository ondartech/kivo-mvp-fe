import type { BffOAuthLoginResult } from "@/lib/server/bff/oauth-flow";

type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validLogin(value: unknown): value is BffOAuthLoginResult {
  if (!object(value) || !object(value.user) || !Array.isArray(value.memberships)) return false;
  if (
    typeof value.access_token !== "string" || value.access_token.length < 1 || value.access_token.length > 16_384 ||
    typeof value.refresh_token !== "string" || value.refresh_token.length < 43 || value.refresh_token.length > 128 ||
    !Number.isSafeInteger(value.expires_in) || (value.expires_in as number) < 1 || (value.expires_in as number) > 3600 ||
    typeof value.user.id !== "string" || value.user.id.length < 1 || value.user.id.length > 128 ||
    typeof value.user.email !== "string" || value.user.email.length < 3 || value.user.email.length > 320 ||
    value.memberships.length > 256
  ) return false;
  return value.memberships.every(item => object(item) &&
    typeof item.organization_id === "string" && item.organization_id.length > 0 && item.organization_id.length <= 128 &&
    typeof item.role === "string" && item.role.length > 0 && item.role.length <= 64 &&
    typeof item.status === "string" && item.status.length > 0 && item.status.length <= 32);
}

function trustedCookieFromResponse(response: Response): string | null {
  const raw = response.headers.get("set-cookie");
  if (!raw || raw.length > 4096) return null;
  const first = raw.split(";", 1)[0];
  const separator = first.indexOf("=");
  if (separator <= 0 || first.slice(0, separator).trim() !== "__Host-ondar-auth-res") return null;
  const value = first.slice(separator + 1).trim();
  return /^[A-Za-z0-9._~-]{32,2048}$/.test(value) ? value : null;
}

function errorPayload(value: unknown): { code?: string; message?: string } {
  if (!object(value)) return {};
  const root = object(value.detail) ? value.detail : object(value.error) ? value.error : value;
  return {
    code: typeof root.code === "string" ? root.code : undefined,
    message: typeof root.message === "string" ? root.message.slice(0, 240) : undefined,
  };
}

async function boundedJson(response: Response): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > 65_536)) throw new Error("Core response invalid");
  if (!response.body) throw new Error("Core response missing");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes: Uint8Array | null = null;
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > 65_536) {
        try { await reader.cancel(); } catch { /* bounded response failure */ }
        throw new Error("Core response too large");
      }
      chunks.push(part.value);
    }
    bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } finally {
    bytes?.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

export function createBffPasswordLoginCoreClient(options: {
  baseUrl: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}) {
  const base = new URL(options.baseUrl);
  const localHttp = base.protocol === "http:" && ["localhost", "127.0.0.1"].includes(base.hostname);
  if ((base.protocol !== "https:" && !localHttp) || base.username || base.password ||
      (base.pathname !== "/" && base.pathname !== "") || base.search || base.hash) {
    throw new Error("Core URL is invalid");
  }
  const requestFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30_000) {
    throw new Error("Core timeout is invalid");
  }

  return Object.freeze({
    async login(input: { email: string; password: string; loginProof: string | null; trustedLoginCookie: string | null }) {
      const headers = new Headers({
        Accept: "application/json",
        "Content-Type": "application/json",
      });
      if (input.loginProof) headers.set("X-Ondar-Login-Proof", input.loginProof);
      if (input.trustedLoginCookie) headers.set("Cookie", `__Host-ondar-auth-res=${input.trustedLoginCookie}`);
      const requestBody = Buffer.from(
        JSON.stringify({ email: input.email, password: input.password }),
        "utf8",
      );
      let response: Response;
      try {
        response = await requestFetch(new URL("/api/v1/auth/login", base), {
          method: "POST",
          headers,
          body: requestBody,
          cache: "no-store",
          credentials: "omit",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        requestBody.fill(0);
        throw new Error("Core login unavailable");
      }
      requestBody.fill(0);
      let payload: unknown;
      try { payload = await boundedJson(response); }
      catch { throw new Error("Core login response unavailable"); }
      if (!response.ok) {
        const error = errorPayload(payload);
        return {
          status: response.status,
          error: {
            code: error.code,
            message: error.message,
            retryAfter: response.headers.get("retry-after"),
          },
        };
      }
      if (!validLogin(payload)) throw new Error("Core login response invalid");
      return {
        status: 200,
        result: {
          access_token: payload.access_token,
          refresh_token: payload.refresh_token,
          expires_in: payload.expires_in,
          user: { id: payload.user.id, email: payload.user.email },
          memberships: payload.memberships.map(item => ({
            organization_id: item.organization_id,
            role: item.role,
            status: item.status,
          })),
        },
        trustedLoginCookie: trustedCookieFromResponse(response),
      };
    },
  });
}
