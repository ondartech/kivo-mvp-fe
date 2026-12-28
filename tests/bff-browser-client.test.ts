"use client";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BffBrowserRequestError,
  fetchWithBff,
  logoutBffSession,
  readBffCsrfCookie,
} from "@/lib/bff-browser-client";

const ORIGIN = "https://app.getondar.com";
const TOKEN = "A".repeat(96);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("BFF browser client", () => {
  it("reads one canonical CSRF cookie and rejects duplicate or malformed values", () => {
    expect(readBffCsrfCookie(`other=x; __Host-ondar_csrf=${TOKEN}`)).toBe(TOKEN);
    expect(
      readBffCsrfCookie(`__Host-ondar_csrf=${TOKEN}; __Host-ondar_csrf=${TOKEN}`),
    ).toBeNull();
    expect(readBffCsrfCookie("__Host-ondar_csrf=bad")).toBeNull();
    expect(readBffCsrfCookie("x".repeat(20_000))).toBeNull();
  });

  it("bootstraps CSRF and sends only the CSRF proof, never a browser Bearer token", async () => {
    const documentMock = { cookie: "" };
    vi.stubGlobal("document", documentMock);
    vi.stubGlobal("window", { location: { origin: ORIGIN } });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === "/api/bff/csrf") {
        documentMock.cookie = `__Host-ondar_csrf=${TOKEN}`;
        return new Response(null, { status: 204 });
      }
      return new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await fetchWithBff("/api/bff/core/organizations/org-1/customers", {
      method: "POST",
      headers: { Authorization: "Bearer should-not-be-sent" },
      body: JSON.stringify({ name: "Example" }),
    });

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [proxyRequest] = fetchMock.mock.calls[1];
    expect(proxyRequest).toBeInstanceOf(Request);
    expect((proxyRequest as Request).url).toBe(
      `${ORIGIN}/api/bff/core/organizations/org-1/customers`,
    );
    const headers = new Headers((proxyRequest as Request).headers);
    expect(headers.get("X-Ondar-CSRF")).toBe(TOKEN);
    expect(headers.get("Authorization")).toBeNull();
    expect(headers.get("Cookie")).toBeNull();
    expect(headers.get("Idempotency-Key")).toBeTruthy();
    expect((proxyRequest as Request).credentials).toBe("same-origin");
    expect((proxyRequest as Request).mode).toBe("same-origin");
    expect((proxyRequest as Request).redirect).toBe("error");
    expect((proxyRequest as Request).cache).toBe("no-store");
  });

  it("revalidates an existing CSRF cookie with the server before state-changing requests", async () => {
    vi.stubGlobal("document", { cookie: `__Host-ondar_csrf=${TOKEN}` });
    vi.stubGlobal("window", { location: { origin: ORIGIN } });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      return input.toString() === "/api/bff/csrf"
        ? new Response(null, { status: 204 })
        : new Response("ok", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await fetchWithBff("/api/bff/core/organizations/org-1/customers", {
      method: "POST",
      body: JSON.stringify({ name: "Example" }),
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0].toString()).toBe("/api/bff/csrf");
    const [request] = fetchMock.mock.calls[1];
    expect(new Headers((request as Request).headers).get("X-Ondar-CSRF")).toBe(TOKEN);
  });

  it("refreshes once on the explicit expired-token response and replays the same request", async () => {
    vi.stubGlobal("document", { cookie: `__Host-ondar_csrf=${TOKEN}` });
    vi.stubGlobal("window", { location: { origin: ORIGIN } });
    let proxyCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === "/api/bff/csrf") return new Response(null, { status: 204 });
      if (url === "/api/bff/auth/refresh") return new Response(null, { status: 204 });
      if (url === `${ORIGIN}/api/bff/core/organizations/org-1/customers`) {
        proxyCalls += 1;
        return proxyCalls === 1
          ? new Response(JSON.stringify({ detail: { code: "AUTHENTICATION_EXPIRED" } }), {
              status: 401,
              headers: { "Content-Type": "application/json" },
            })
          : new Response("retried", { status: 200 });
      }
      throw new Error("unexpected URL");
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await fetchWithBff("/api/bff/core/organizations/org-1/customers", {
      method: "POST",
      body: JSON.stringify({ amount: 10 }),
    });

    expect(response.status).toBe(200);
    expect(proxyCalls).toBe(2);
    expect(fetchMock.mock.calls.map(([input]) =>
      input instanceof Request ? new URL(input.url).pathname : input.toString(),
    )).toEqual([
      "/api/bff/csrf",
      "/api/bff/core/organizations/org-1/customers",
      "/api/bff/csrf",
      "/api/bff/auth/refresh",
      "/api/bff/core/organizations/org-1/customers",
    ]);
    const firstProxy = fetchMock.mock.calls[1][0] as Request;
    const retryProxy = fetchMock.mock.calls[4][0] as Request;
    expect(firstProxy.headers.get("Idempotency-Key")).toBe(
      retryProxy.headers.get("Idempotency-Key"),
    );
    expect(firstProxy.headers.get("X-Ondar-CSRF")).toBe(TOKEN);
    expect(retryProxy.headers.get("X-Ondar-CSRF")).toBe(TOKEN);
  });

  it("does not refresh on unrelated Core 401 responses", async () => {
    vi.stubGlobal("document", { cookie: `__Host-ondar_csrf=${TOKEN}` });
    vi.stubGlobal("window", { location: { origin: ORIGIN } });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url === "/api/bff/csrf") return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ detail: { code: "MEMBERSHIP_REVOKED" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await fetchWithBff("/api/bff/core/organizations/org-1/customers", {
      method: "POST",
      body: "{}",
    });

    expect(response.status).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("logs out through the same-origin BFF route with CSRF proof", async () => {
    vi.stubGlobal("document", { cookie: `__Host-ondar_csrf=${TOKEN}` });
    vi.stubGlobal("window", { location: { origin: ORIGIN } });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      input.toString() === "/api/bff/csrf"
        ? new Response(null, { status: 204 })
        : new Response(null, { status: 204 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await logoutBffSession();

    expect(response.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [logoutPath, logoutInit] = fetchMock.mock.calls[1];
    expect(logoutPath).toBe("/api/bff/auth/logout");
    expect(new Headers(logoutInit?.headers).get("X-Ondar-CSRF")).toBe(TOKEN);
    expect(logoutInit?.method).toBe("POST");
  });


  it("allows only same-origin account-link endpoints and attaches CSRF proof", async () => {
    const documentMock = { cookie: "" };
    vi.stubGlobal("document", documentMock);
    vi.stubGlobal("window", { location: { origin: ORIGIN } });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (input.toString() === "/api/bff/csrf") {
        documentMock.cookie = `__Host-ondar_csrf=${TOKEN}`;
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ authorization_url: "https://accounts.google.com/o/oauth2/v2/auth" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await fetchWithBff("/api/bff/account-link/google/start", { method: "POST" });

    expect(response.status).toBe(200);
    const request = fetchMock.mock.calls[1][0] as Request;
    expect(request.url).toBe(`${ORIGIN}/api/bff/account-link/google/start`);
    expect(request.headers.get("X-Ondar-CSRF")).toBe(TOKEN);
    expect(request.headers.get("Authorization")).toBeNull();
    expect(request.headers.get("Cookie")).toBeNull();
  });

  it("rejects lookalike account-link paths", async () => {
    vi.stubGlobal("document", { cookie: `__Host-ondar_csrf=${TOKEN}` });
    vi.stubGlobal("window", { location: { origin: ORIGIN } });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchWithBff("/api/bff/account-link.evil/start", { method: "POST" }))
      .rejects.toBeInstanceOf(BffBrowserRequestError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses external URLs before reading or disclosing the CSRF token", async () => {
    vi.stubGlobal("document", { cookie: `__Host-ondar_csrf=${TOKEN}` });
    vi.stubGlobal("window", { location: { origin: ORIGIN } });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchWithBff("https://attacker.example/collect", { method: "POST" }),
    ).rejects.toBeInstanceOf(BffBrowserRequestError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
