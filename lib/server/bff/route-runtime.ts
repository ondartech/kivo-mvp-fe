import "server-only";

import { constants, createPrivateKey, sign } from "node:crypto";

import { createBffWorkloadTokenProvider } from "@/lib/server/bff/bff-workload-token-provider";
import { createBffServerRuntime } from "@/lib/server/bff/server-runtime";

function required(name: string): string {
  const value = process.env[name];
  if (!value || value.trim() !== value) throw new Error("BFF runtime is not configured");
  return value;
}

function decodeKey(value: string, expectedBytes?: number): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("BFF runtime is not configured");
  const bytes = Buffer.from(value, "base64url");
  if (
    bytes.toString("base64url") !== value ||
    bytes.length < (expectedBytes ?? 32) ||
    bytes.length > 128 ||
    (expectedBytes !== undefined && bytes.length !== expectedBytes)
  ) {
    throw new Error("BFF runtime is not configured");
  }
  return new Uint8Array(bytes);
}

function keyRing(prefix: string): { activeKeyId: string; keys: ReadonlyMap<string, Uint8Array> } {
  const activeKeyId = required(prefix + "_ACTIVE_KEY_ID");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(activeKeyId)) throw new Error("BFF runtime is not configured");
  const previousKeyId = process.env[prefix + "_PREVIOUS_KEY_ID"];
  if (
    previousKeyId !== undefined &&
    (!/^[A-Za-z0-9_-]{1,64}$/.test(previousKeyId) || previousKeyId === activeKeyId)
  ) {
    throw new Error("BFF runtime is not configured");
  }
  const keys = new Map<string, Uint8Array>();
  for (const id of [activeKeyId, previousKeyId].filter(
    (value): value is string => Boolean(value),
  )) {
    const encoded = required(prefix + "_KEY_" + id);
    keys.set(id, decodeKey(encoded, 32));
  }
  if (keys.size < 1) throw new Error("BFF runtime is not configured");
  return { activeKeyId, keys };
}

/** Build a fresh, explicit BFF composition from server-only deployment inputs. */
export function getBffRouteRuntime() {
  const algorithm = required("BFF_WORKLOAD_SIGNING_ALGORITHM");
  if (algorithm !== "RS256" && algorithm !== "PS256") throw new Error("BFF runtime is not configured");
  const privateKey = createPrivateKey(required("BFF_WORKLOAD_PRIVATE_KEY_PEM").replace(/\\n/g, "\n"));
  if (privateKey.asymmetricKeyType !== "rsa" || (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error("BFF runtime is not configured");
  }
  const signer = {
    async sign(input: { algorithm: "RS256" | "PS256"; signingInput: Uint8Array }) {
      const signature = sign("RSA-SHA256", Buffer.from(input.signingInput), {
        key: privateKey,
        padding: input.algorithm === "PS256" ? constants.RSA_PKCS1_PSS_PADDING : constants.RSA_PKCS1_PADDING,
        ...(input.algorithm === "PS256" ? { saltLength: 32 } : {}),
      });
      return new Uint8Array(signature);
    },
  };
  const workloadTokenProvider = createBffWorkloadTokenProvider({
    issuer: required("BFF_WORKLOAD_ISSUER"),
    audience: required("BFF_WORKLOAD_AUDIENCE"),
    subject: required("BFF_WORKLOAD_SUBJECT"),
    algorithm,
    signer,
  });

  return createBffServerRuntime({
    coreBaseUrl: required("BFF_CORE_BASE_URL"),
    callbackUris: {
      google: required("BFF_GOOGLE_CALLBACK_URI"),
      microsoft: required("BFF_MICROSOFT_CALLBACK_URI"),
    },
    lookupKey: decodeKey(required("BFF_SESSION_LOOKUP_KEY")),
    workloadTokenProvider,
    credentialProtection: keyRing("BFF_CREDENTIAL_ENCRYPTION"),
    oauthTransactionProtection: keyRing("BFF_OAUTH_TRANSACTION_ENCRYPTION"),
  });
}
