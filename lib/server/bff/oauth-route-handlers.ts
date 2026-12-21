import {
  completeBffOAuth,
  startBffOAuth,
  type BffOAuthDependencies,
  type BffOAuthProvider,
  type BffOAuthCookieRequest,
  type BffOAuthCookieResponse,
} from "@/lib/server/bff/oauth-flow";

type CookieOptions = {
  httpOnly: true;
  secure: true;
  sameSite: "lax";
  path: "/";
  maxAge: number;
};

type CookieWrite = { name: string; value: string; options: CookieOptions };

function parseCookies(header: string | null): Map<string, string | undefined> {
  const values = new Map<string, string | undefined>();
  if (!header || header.length > 16_384) return values;
  for (const segment of header.split(";")) {
    const separator = segment.indexOf("=");
    if (separator <= 0) continue;
    const name = segment.slice(0, separator).trim();
    const value = segment.slice(separator + 1).trim();
    if (!name || name.length > 192) continue;
    if (values.has(name)) {
      values.set(name, undefined);
    } else {
      values.set(name, value.length <= 4096 ? value : undefined);
    }
  }
  return values;
}

function createCookieAdapters(request: Request): {
  request: BffOAuthCookieRequest;
  response: BffOAuthCookieResponse;
  commit: (status: number, location?: URL) => Response;
} {
  const cookieValues = parseCookies(request.headers.get("cookie"));
  const headers = new Headers();
  const writes: CookieWrite[] = [];

  const requestAdapter: BffOAuthCookieRequest = {
    cookies: {
      get: (name) => {
        const value = cookieValues.get(name);
        return value === undefined ? undefined : { value };
      },
    },
    headers: request.headers,
  };

  const responseAdapter: BffOAuthCookieResponse = {
    headers,
    cookies: {
      set: (name, value, options) => {
        writes.push({ name, value, options });
      },
    },
  };

  return {
    request: requestAdapter,
    response: responseAdapter,
    commit: (status, location) => {
      const outputHeaders = new Headers(headers);
      if (!outputHeaders.has("Cache-Control")) {
        outputHeaders.set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
        outputHeaders.set("Pragma", "no-cache");
        outputHeaders.set("Expires", "0");
      }
      if (location) outputHeaders.set("Location", location.toString());
      outputHeaders.set("Referrer-Policy", "no-referrer");
      outputHeaders.set("X-Content-Type-Options", "nosniff");
      for (const write of writes) {
        const parts = [
          `${write.name}=${write.value}`,
          `Path=${write.options.path}`,
          `Max-Age=${write.options.maxAge}`,
          "SameSite=Lax",
        ];
        if (write.options.httpOnly) parts.push("HttpOnly");
        if (write.options.secure) parts.push("Secure");
        outputHeaders.append("Set-Cookie", parts.join("; "));
      }
      return new Response(null, { status, headers: outputHeaders });
    },
  };
}

function validProvider(value: string): value is BffOAuthProvider {
  return value === "google" || value === "microsoft";
}

function safeCallbackUri(callbackUri: string): URL {
  const base = new URL(callbackUri);
  const localHttp =
    base.protocol === "http:" &&
    (base.hostname === "localhost" || base.hostname === "127.0.0.1");
  if (
    (base.protocol !== "https:" && !localHttp) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new Error("OAuth callback configuration is invalid");
  }
  return base;
}

function callbackLocation(callbackUri: string, path: string): URL {
  const base = safeCallbackUri(callbackUri);
  return new URL(path, base.origin);
}

function loginErrorLocation(callbackUri: string, code: string): URL | null {
  try {
    const location = callbackLocation(callbackUri, "/login");
    location.searchParams.set("error", code);
    return location;
  } catch {
    return null;
  }
}


/**
 * Request/Response adapter for Next.js route handlers. It deliberately takes
 * dependencies as arguments: no global registry, process-local session store,
 * environment discovery or implicit runtime composition is introduced.
 */
export function createBffOAuthRouteHandlers(dependencies: BffOAuthDependencies) {
  return Object.freeze({
    async start(request: Request, providerValue: string): Promise<Response> {
      if (!validProvider(providerValue)) {
        return new Response(null, {
          status: 404,
          headers: {
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        });
      }
      const adapters = createCookieAdapters(request);
      try {
        const result = await startBffOAuth(
          providerValue,
          adapters.request,
          adapters.response,
          dependencies,
        );
        return adapters.commit(
          302,
          new URL(result.authorizationUrl),
        );
      } catch {
        const location = loginErrorLocation(
          dependencies.callbackUris[providerValue],
          "OAUTH_FAILED",
        );
        return location ? adapters.commit(303, location) : adapters.commit(503);
      }
    },

    async callback(request: Request, providerValue: string): Promise<Response> {
      if (!validProvider(providerValue)) {
        return new Response(null, {
          status: 404,
          headers: {
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
          },
        });
      }
      const adapters = createCookieAdapters(request);
      let callback: URL;
      try {
        callback = new URL(request.url);
      } catch {
        const location = loginErrorLocation(
          dependencies.callbackUris[providerValue],
          "OAUTH_FAILED",
        );
        return location ? adapters.commit(303, location) : adapters.commit(503);
      }

      let expectedCallback: URL | null = null;
      try {
        expectedCallback = safeCallbackUri(dependencies.callbackUris[providerValue]);
      } catch {
        expectedCallback = null;
      }
      const states = callback.searchParams.getAll("state");
      const codes = callback.searchParams.getAll("code");
      const errors = callback.searchParams.getAll("error");
      const callbackBindingValid =
        expectedCallback !== null &&
        callback.origin === expectedCallback.origin &&
        callback.pathname === expectedCallback.pathname &&
        !callback.hash;
      const queryBindingValid =
        states.length === 1 &&
        codes.length <= 1 &&
        errors.length <= 1 &&
        !(codes.length === 1 && errors.length === 1);

      const outcome = await completeBffOAuth(
        {
          provider: providerValue,
          code: callbackBindingValid && queryBindingValid ? codes[0] ?? null : null,
          state: states[0] ?? null,
          providerError: !callbackBindingValid || !queryBindingValid
            ? "invalid_callback"
            : errors[0] ?? null,
        },
        adapters.request,
        adapters.response,
        dependencies,
      );
      let location: URL | null = null;
      try {
        location = outcome.status === "authenticated"
          ? callbackLocation(dependencies.callbackUris[providerValue], outcome.redirectTo)
          : loginErrorLocation(dependencies.callbackUris[providerValue], outcome.errorCode);
      } catch {
        location = null;
      }
      return location ? adapters.commit(303, location) : adapters.commit(503);
    },
  });
}
