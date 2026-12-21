import { describe, expect, it, vi } from "vitest";

import {
  BffWorkloadTokenIssuanceError,
  createBffWorkloadTokenProvider,
} from "@/lib/server/bff/bff-workload-token-provider";

function decodePart(value: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
}

describe("provider-neutral BFF workload token provider", () => {
  it("creates a short-lived token with the exact Core trust claims and one endpoint role", async () => {
    const sign = vi.fn(async () => new Uint8Array(384).fill(3));
    const provider = createBffWorkloadTokenProvider({
      issuer: "https://identity.getondar.com/workloads",
      audience: "ondar-core-bff",
      subject: "ondar-web-bff",
      algorithm: "PS256",
      signer: { sign },
      now: () => 1_800_000_000,
      ttlSeconds: 120,
    });

    const token = await provider.issueAccessToken("bff.session.create");
    const [headerPart, payloadPart, signaturePart] = token.split(".");
    const header = decodePart(headerPart);
    const payload = decodePart(payloadPart);

    expect(header).toEqual({ alg: "PS256", typ: "JWT" });
    expect(payload).toEqual({
      iss: "https://identity.getondar.com/workloads",
      aud: "ondar-core-bff",
      sub: "ondar-web-bff",
      iat: 1_800_000_000,
      exp: 1_800_000_120,
      token_use: "bff_workload_access",
      jti: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      roles: ["bff.session.create"],
    });
    expect(Buffer.from(signaturePart, "base64url")).toHaveLength(384);
    expect(sign).toHaveBeenCalledWith(expect.objectContaining({ algorithm: "PS256" }));
  });

  it("supports the Core-approved RS256 algorithm", async () => {
    const provider = createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "audience",
      subject: "subject",
      algorithm: "RS256",
      signer: { sign: async () => new Uint8Array(256).fill(1) },
      now: () => 1_800_000_000,
    });

    const token = await provider.issueAccessToken("bff.session.lookup");
    expect(decodePart(token.split(".")[0]).alg).toBe("RS256");
  });

  it("issues the three dedicated refresh roles", async () => {
    const provider = createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "audience",
      subject: "subject",
      algorithm: "RS256",
      signer: { sign: async () => new Uint8Array(256).fill(1) },
      now: () => 1_800_000_000,
    });

    for (const role of [
      "bff.session.refresh.claim",
      "bff.session.refresh.release",
      "auth.refresh.for_bff",
    ] as const) {
      const token = await provider.issueAccessToken(role);
      expect(decodePart(token.split(".")[1]).roles).toEqual([role]);
    }
  });

  it("rejects roles outside the explicitly granted BFF operations", async () => {
    const provider = createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "audience",
      subject: "subject",
      algorithm: "RS256",
      signer: { sign: async () => new Uint8Array(256).fill(1) },
      now: () => 1_800_000_000,
    });

    await expect(provider.issueAccessToken("bff.auth.refresh" as never)).rejects.toBeInstanceOf(
      BffWorkloadTokenIssuanceError,
    );
  });

  it("rejects token lifetimes outside Core's maximum five-minute profile", () => {
    expect(() => createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "audience",
      subject: "subject",
      algorithm: "RS256",
      signer: { sign: async () => new Uint8Array(256).fill(1) },
      ttlSeconds: 301,
    })).toThrow(BffWorkloadTokenIssuanceError);
  });

  it("enforces Core issuer, audience and subject claim bounds", () => {
    const signer = { sign: async () => new Uint8Array(256).fill(1) };
    expect(() => createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "a".repeat(256),
      subject: "subject",
      algorithm: "RS256",
      signer,
    })).toThrow(BffWorkloadTokenIssuanceError);
    expect(() => createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "audience",
      subject: "s".repeat(256),
      algorithm: "RS256",
      signer,
    })).toThrow(BffWorkloadTokenIssuanceError);
  });

  it("does not expose signer errors or accept malformed signatures", async () => {
    const unavailable = createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "audience",
      subject: "subject",
      algorithm: "RS256",
      signer: { sign: async () => { throw new Error("private-key-detail"); } },
    });
    await expect(unavailable.issueAccessToken("bff.session.revoke")).rejects.toBeInstanceOf(
      BffWorkloadTokenIssuanceError,
    );

    const malformed = createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "audience",
      subject: "subject",
      algorithm: "RS256",
      signer: { sign: async () => new Uint8Array(32).fill(1) },
    });
    await expect(malformed.issueAccessToken("bff.session.revoke")).rejects.toBeInstanceOf(
      BffWorkloadTokenIssuanceError,
    );
  });

  it("includes the configured verification key ID in the JOSE header", async () => {
    const provider = createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "audience",
      subject: "subject",
      algorithm: "RS256",
      keyId: "active-2026-12",
      signer: { sign: async () => new Uint8Array(256).fill(1) },
      now: () => 1_800_000_000,
    });
    const token = await provider.issueAccessToken("bff.session.lookup");
    expect(decodePart(token.split(".")[0])).toEqual({
      alg: "RS256",
      typ: "JWT",
      kid: "active-2026-12",
    });
  });

  it("rejects malformed configured verification key IDs", () => {
    expect(() => createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "audience",
      subject: "subject",
      algorithm: "RS256",
      keyId: "bad key id",
      signer: { sign: async () => new Uint8Array(256).fill(1) },
    })).toThrow(BffWorkloadTokenIssuanceError);
  });
});


  it("issues a fresh cryptographically random jti for every workload token", async () => {
    const provider = createBffWorkloadTokenProvider({
      issuer: "issuer",
      audience: "audience",
      subject: "subject",
      algorithm: "RS256",
      signer: { sign: async () => new Uint8Array(256).fill(1) },
      now: () => 1_800_000_000,
    });
    const first = decodePart((await provider.issueAccessToken("bff.session.lookup")).split(".")[1]);
    const second = decodePart((await provider.issueAccessToken("bff.session.lookup")).split(".")[1]);
    expect(first.jti).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(second.jti).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(first.jti).not.toBe(second.jti);
  });
