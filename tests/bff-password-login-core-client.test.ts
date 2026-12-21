import { describe, expect, it, vi } from "vitest";
import { createBffPasswordLoginCoreClient } from "@/lib/server/bff/bff-password-login-core-client";

const LOGIN = {
  access_token: "access-secret",
  refresh_token: "r".repeat(48),
  expires_in: 900,
  user: { id: "user-1", email: "person@example.com" },
  memberships: [{ organization_id: "org-1", role: "OWNER", status: "ACTIVE" }],
};

describe("BFF password login Core client", () => {
  it("forwards only the trusted-login cookie and proof, and captures the renewed cookie", async () => {
    const fetch = vi.fn(async (_url: URL, init: RequestInit) => {
      const headers = new Headers(init.headers);
      expect(headers.get("cookie")).toBe("__Host-ondar-auth-res=" + "t".repeat(80));
      expect(headers.get("x-ondar-login-proof")).toBe("p".repeat(40));
      expect(headers.has("authorization")).toBe(false);
      return new Response(JSON.stringify({ ...LOGIN, user: { ...LOGIN.user, private_field: "must-not-escape" }, memberships: [{ ...LOGIN.memberships[0], private_field: "must-not-escape" }] }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Set-Cookie": "__Host-ondar-auth-res=" + "n".repeat(80) + "; Path=/; Max-Age=604800; Secure; HttpOnly; SameSite=Lax",
        },
      });
    });
    const client = createBffPasswordLoginCoreClient({ baseUrl: "https://api.getondar.com", fetch });
    const result = await client.login({ email: "person@example.com", password: "correct horse", loginProof: "p".repeat(40), trustedLoginCookie: "t".repeat(80) });
    expect(result.status).toBe(200);
    expect(result.result).toEqual(LOGIN);
    expect(JSON.stringify(result.result)).not.toContain("must-not-escape");
    expect(result.trustedLoginCookie).toBe("n".repeat(80));
  });

  it("does not forward malformed trusted-login cookie values", async () => {
    const fetch = vi.fn(async (_url: URL, init: RequestInit) => {
      expect(new Headers(init.headers).has("cookie")).toBe(false);
      return new Response(JSON.stringify(LOGIN), { status: 200 });
    });
    const client = createBffPasswordLoginCoreClient({ baseUrl: "https://api.getondar.com", fetch });
    await client.login({ email: "person@example.com", password: "correct horse", loginProof: null, trustedLoginCookie: "invalid; cookie" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});