"use client";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createBffCsrfToken } from "@/lib/server/bff/csrf-protection";
import {
  BffBrowserRequestError,
  fetchWithBff,
  readBffCsrfCookie,
} from "@/lib/bff-browser-client";

const ORIGIN = "https://app.getondar.com";
const SESSION_ID = "9c4b26f0-1c0d-4c5a-9f36-4a4e9d2a3c11";
const KEY = new Uint8Array(32).fill(9);
const TOKEN = createBffCsrfToken(SESSION_ID, KEY, 1_797_000_000_000);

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

  it("reuses the existing CSRF cookie without an extra bootstrap request", async () => {
    vi.stubGlobal("document", { cookie: `__Host-ondar_csrf=${TOKEN}` });
    vi.stubGlobal("window", { location: { origin: ORIGIN } });
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchWithBff("/api/bff/core/organizations/org-1/memberships");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    expect(new Headers(init?.headers).has("X-Ondar-CSRF")).toBe(false);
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
