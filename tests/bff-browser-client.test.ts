"use client";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BffBrowserRequestError,
  fetchWithBff,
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
      const url = input.toString();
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
    const [proxyUrl, proxyInit] = fetchMock.mock.calls[1];
    expect(proxyUrl.toString()).toBe(
      `${ORIGIN}/api/bff/core/organizations/org-1/customers`,
    );
    const headers = new Headers(proxyInit?.headers);
    expect(headers.get("X-Ondar-CSRF")).toBe(TOKEN);
    expect(headers.get("Authorization")).toBeNull();
    expect(headers.get("Cookie")).toBeNull();
    expect(headers.get("Idempotency-Key")).toBeTruthy();
    expect(proxyInit?.credentials).toBe("same-origin");
    expect(proxyInit?.mode).toBe("same-origin");
    expect(proxyInit?.redirect).toBe("error");
    expect(proxyInit?.cache).toBe("no-store");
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
    const [, init] = fetchMock.mock.calls[1];
    expect(new Headers(init?.headers).get("X-Ondar-CSRF")).toBe(TOKEN);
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
