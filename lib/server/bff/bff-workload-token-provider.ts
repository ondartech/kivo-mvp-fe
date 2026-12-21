import { randomUUID } from "node:crypto";

import type {
  BffSessionWorkloadRole,
  BffWorkloadTokenProvider,
} from "@/lib/server/bff/bff-core-session-client";

export type BffWorkloadSigningAlgorithm = "RS256" | "PS256";

export interface BffWorkloadJwtSigner {
  sign(input: {
    algorithm: BffWorkloadSigningAlgorithm;
    signingInput: Uint8Array;
  }): Promise<Uint8Array>;
}

export class BffWorkloadTokenIssuanceError extends Error {
  constructor() {
    super("BFF workload authentication is temporarily unavailable");
    this.name = "BffWorkloadTokenIssuanceError";
  }
}

type ProviderOptions = {
  issuer: string;
  audience: string;
  subject: string;
  algorithm: BffWorkloadSigningAlgorithm;
  keyId?: string;
  signer: BffWorkloadJwtSigner;
  ttlSeconds?: number;
  now?: () => number;
};

const ALLOWED_ROLES = new Set<BffSessionWorkloadRole>([
  "bff.session.create",
  "bff.session.lookup",
  "bff.session.credentials.replace",
  "bff.session.touch",
  "bff.session.revoke",
  "bff.session.dispatch.admit",
  "bff.session.refresh.claim",
  "bff.session.refresh.release",
  "auth.refresh.for_bff",
]);
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const DEFAULT_TTL_SECONDS = 120;

function validIdentityClaim(value: string, maxLength: number): boolean {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxLength &&
    value.trim() === value &&
    !/[\r\n]/.test(value)
  );
}

function encodeJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/**
 * Provider-neutral workload JWT issuer. The signer owns private-key custody
 * and may later be backed by a remote HSM; this class only constructs the
 * exact claims and compact-JWS signing input accepted by Core.
 */
export function createBffWorkloadTokenProvider(
  options: ProviderOptions,
): BffWorkloadTokenProvider {
  if (
    !options ||
    !validIdentityClaim(options.issuer, 512) ||
    !validIdentityClaim(options.audience, 255) ||
    !validIdentityClaim(options.subject, 255) ||
    (options.algorithm !== "RS256" && options.algorithm !== "PS256") ||
    (options.keyId !== undefined && (typeof options.keyId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(options.keyId))) ||
    !options.signer ||
    typeof options.signer.sign !== "function"
  ) {
    throw new BffWorkloadTokenIssuanceError();
  }

  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 300) {
    throw new BffWorkloadTokenIssuanceError();
  }

  return Object.freeze({
    async issueAccessToken(role: BffSessionWorkloadRole): Promise<string> {
      try {
        if (!ALLOWED_ROLES.has(role)) throw new BffWorkloadTokenIssuanceError();
        const now = (options.now ?? (() => Math.floor(Date.now() / 1000)))();
        if (!Number.isSafeInteger(now) || now < 1) {
          throw new BffWorkloadTokenIssuanceError();
        }

        const header = encodeJson({
          alg: options.algorithm,
          typ: "JWT",
          ...(options.keyId ? { kid: options.keyId } : {}),
        });
        const payload = encodeJson({
          iss: options.issuer,
          aud: options.audience,
          sub: options.subject,
          iat: now,
          exp: now + ttlSeconds,
          token_use: "bff_workload_access",
          jti: randomUUID(),
          roles: [role],
        });
        const signingInput = Buffer.from(`${header}.${payload}`, "utf8");
        const signature = await options.signer.sign({
          algorithm: options.algorithm,
          signingInput,
        });
        if (
          !(signature instanceof Uint8Array) ||
          signature.byteLength < 128 ||
          signature.byteLength > 1024
        ) {
          throw new BffWorkloadTokenIssuanceError();
        }
        const token = `${header}.${payload}.${Buffer.from(signature).toString("base64url")}`;
        if (token.length > 16_384 || !BASE64URL_PATTERN.test(header) || !BASE64URL_PATTERN.test(payload)) {
          throw new BffWorkloadTokenIssuanceError();
        }
        return token;
      } catch {
        throw new BffWorkloadTokenIssuanceError();
      }
    },
  });
}
