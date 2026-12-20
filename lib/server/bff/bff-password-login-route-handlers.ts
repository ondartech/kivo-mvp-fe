import { serializeBffCredentialPayload } from "@/lib/server/bff/credential-payload";
import type { BffOAuthLoginResult, BffOAuthCoreClient } from "@/lib/server/bff/oauth-flow";
import type { BffRuntime } from "@/lib/server/bff/runtime";
import type { BffRouteRequest, BffRouteResponse } from "@/lib/server/bff/session-route-boundary";

export type BffPasswordLoginCore = {
  login(input: { email: string; password: string; loginProof: string | null; trustedLoginCookie: string | null }): Promise<{
    status: number;
    result?: BffOAuthLoginResult;
    trustedLoginCookie?: string | null;
    error?: { code?: string; message?: string; retryAfter?: string | null };
  }>;
};

type CookieWrite = { name: string; value: string; options: {
  httpOnly: true; secure: true; sameSite: "lax"; path: "/"; maxAge: number;
}};

function cookies(request: Request) {
  const values = new Map<string, string | undefined>();
  const header = request.headers.get("cookie");
  if (header && header.length <= 16_384) {
    for (const part of header.split(";")) {
      const index = part.indexOf("=");
      if (index <= 0) continue;
      const name = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      if (values.has(name)) values.set(name, undefined);
      else values.set(name, value.length <= 4096 ? value : undefined);
    }
  }
  const writes: CookieWrite[] = [];
  const req: BffRouteRequest = { cookies: { get: name => {
    const value = values.get(name);
    return value === undefined ? undefined : { value };
  }}};
  const res: BffRouteResponse = { cookies: { set: (name, value, options) => {
    writes.push({ name, value, options });
  }}};
  return { req, res, writes };
}

function adapterCookieValue(request: Request, name: string): string | null {
  const values = cookies(request).req.cookies.get(name)?.value;
  return values ?? null;
}

function validateOrigins(values: readonly string[]): Set<string> {
  if (!Array.isArray(values) || values.length < 1 || values.length > 16) {
    throw new Error("BFF login origin configuration is invalid");
  }
  const origins = new Set<string>();
  for (const value of values) {
    let url: URL;
    try { url = new URL(value); }
    catch { throw new Error("BFF login origin configuration is invalid"); }
    const localHttp = url.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(url.hostname);
    if ((url.protocol !== "https:" && !localHttp) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash || url.origin !== value) {
      throw new Error("BFF login origin configuration is invalid");
    }
    origins.add(url.origin);
  }
  if (origins.size !== values.length) {
    throw new Error("BFF login origin configuration contains duplicates");
  }
  return origins;
}

function safeError(status: number, code: string, message: string, retryAfter?: string | null): Response {
  const headers = new Headers({
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    "Pragma": "no-cache",
    "Expires": "0",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": "application/json; charset=utf-8",
  });
  if (retryAfter && /^\d{1,3}$/.test(retryAfter)) {
    const seconds = Number(retryAfter);
    if (seconds >= 1 && seconds <= 300) headers.set("Retry-After", String(seconds));
  }
  return new Response(JSON.stringify({ error: { code, message } }), { status, headers });
}

export function createBffPasswordLoginRouteHandlers(options: {
  core: BffPasswordLoginCore;
  sessions: BffRuntime;
  cleanup: Pick<BffOAuthCoreClient, "logout">;
  allowedOrigins: readonly string[];
}) {
  if (!options || !options.core || typeof options.core.login !== "function" ||
      !options.sessions || typeof options.sessions.createSession !== "function" ||
      !options.cleanup || typeof options.cleanup.logout !== "function") {
    throw new Error("BFF password login dependencies are incomplete");
  }
  const origins = validateOrigins(options.allowedOrigins);
  return Object.freeze({
    async login(request: Request): Promise<Response> {
      const origin = request.headers.get("origin");
      const fetchSite = request.headers.get("sec-fetch-site");
      if (!origin || !origins.has(origin) || (fetchSite !== null && fetchSite !== "same-origin")) {
        return safeError(403, "LOGIN_REQUEST_REJECTED", "Sign-in request could not be accepted.");
      }
      if (request.method !== "POST") return safeError(405, "METHOD_NOT_ALLOWED", "Method not allowed.");
      const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "application/json") return safeError(415, "UNSUPPORTED_MEDIA_TYPE", "Unsupported request format.");
      const declared = request.headers.get("content-length");
      if (declared && (!/^\d+$/.test(declared) || Number(declared) > 16_384)) {
        return safeError(413, "REQUEST_TOO_LARGE", "Sign-in request is too large.");
      }
      let raw: Uint8Array;
      const chunks: Uint8Array[] = [];
      try {
        const reader = request.body?.getReader();
        if (!reader) return safeError(400, "INVALID_REQUEST", "Invalid sign-in request.");
        let total = 0;
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > 16_384) {
            await reader.cancel();
            return safeError(413, "REQUEST_TOO_LARGE", "Sign-in request is too large.");
          }
          chunks.push(part.value);
        }
        raw = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { raw.set(chunk, offset); offset += chunk.byteLength; }
      } catch {
        return safeError(400, "INVALID_REQUEST", "Invalid sign-in request.");
      } finally {
        for (const chunk of chunks) chunk.fill(0);
      }
      let body: unknown;
      try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
      catch { raw.fill(0); return safeError(400, "INVALID_REQUEST", "Invalid sign-in request."); }
      raw.fill(0);
      if (!body || typeof body !== "object" || Array.isArray(body)) return safeError(400, "INVALID_REQUEST", "Invalid sign-in request.");
      const input = body as Record<string, unknown>;
      if (Object.keys(input).some(key => key !== "email" && key !== "password") ||
          typeof input.email !== "string" || input.email.length < 3 || input.email.length > 320 ||
          typeof input.password !== "string" || input.password.length < 1 || input.password.length > 128) {
        return safeError(400, "INVALID_REQUEST", "Invalid sign-in request.");
      }
      const proof = request.headers.get("x-ondar-login-proof");
      if (proof !== null && (proof.length < 16 || proof.length > 4096)) {
        return safeError(400, "INVALID_REQUEST", "Invalid sign-in request.");
      }
      let outcome: Awaited<ReturnType<BffPasswordLoginCore["login"]>>;
      try {
        const trustedCookie = adapterCookieValue(request, "__Host-ondar-auth-res");
        outcome = await options.core.login({
          email: input.email,
          password: input.password,
          loginProof: proof,
          trustedLoginCookie: trustedCookie && /^[A-Za-z0-9._~-]{32,2048}$/.test(trustedCookie) ? trustedCookie : null,
        });
      } catch {
        return safeError(503, "AUTH_SERVICE_UNAVAILABLE", "Sign-in is temporarily unavailable.");
      }
      if (outcome.status !== 200 || !outcome.result) {
        const error = outcome.error ?? {};
        return safeError(
          outcome.status >= 400 && outcome.status <= 599 ? outcome.status : 503,
          error.code && /^[A-Z0-9_]{1,96}$/.test(error.code) ? error.code : "LOGIN_FAILED",
          error.message && error.message.length <= 240 ? error.message : "Sign in failed.",
          error.retryAfter,
        );
      }

      const login = outcome.result;
      const adapter = cookies(request);
      let payload: Buffer | null = null;
      try {
        payload = serializeBffCredentialPayload({
          accessToken: login.access_token,
          refreshToken: login.refresh_token,
          accessTokenExpiresAt: Date.now() + login.expires_in * 1000,
        });
        await options.sessions.createSession({ credentialPayload: payload }, adapter.res);
      } catch {
        try {
          await options.cleanup.logout({
            accessToken: login.access_token,
            refreshToken: login.refresh_token,
          });
        } catch {
          // Best-effort cleanup; never disclose Core/provider diagnostics.
        }
        return safeError(503, "AUTH_SESSION_UNAVAILABLE", "Sign-in is temporarily unavailable. Please try again.");
      } finally {
        payload?.fill(0);
      }

      if (outcome.trustedLoginCookie && /^[A-Za-z0-9._~-]{32,2048}$/.test(outcome.trustedLoginCookie)) {
        adapter.res.cookies.set("__Host-ondar-auth-res", outcome.trustedLoginCookie, {
          httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 604_800,
        });
      }
      const headers = new Headers({
        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        "Pragma": "no-cache",
        "Expires": "0",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Type": "application/json; charset=utf-8",
      });
      for (const write of adapter.writes) {
        headers.append("Set-Cookie", [
          `${write.name}=${write.value}`,
          `Path=${write.options.path}`,
          `Max-Age=${write.options.maxAge}`,
          "SameSite=Lax", "Secure", "HttpOnly",
        ].join("; "));
      }
      return new Response(JSON.stringify({
        user: login.user,
        memberships: login.memberships,
      }), { status: 200, headers });
    },
  });
}
