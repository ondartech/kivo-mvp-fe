export type BffCredentialPayload = {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
};

export function parseBffCredentialPayload(
  value: Uint8Array,
): BffCredentialPayload | null {
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(value),
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const payload = parsed as Record<string, unknown>;
    const keys = Object.keys(payload).sort();
    if (
      keys.length !== 4 ||
      keys[0] !== "access_token" ||
      keys[1] !== "access_token_expires_at" ||
      keys[2] !== "refresh_token" ||
      keys[3] !== "version" ||
      payload.version !== 1 ||
      typeof payload.access_token !== "string" ||
      payload.access_token.length < 1 ||
      payload.access_token.length > 16_384 ||
      typeof payload.refresh_token !== "string" ||
      payload.refresh_token.length < 43 ||
      payload.refresh_token.length > 128 ||
      typeof payload.access_token_expires_at !== "string"
    ) {
      return null;
    }
    const expiresAt = Date.parse(payload.access_token_expires_at);
    if (
      !Number.isFinite(expiresAt) ||
      new Date(expiresAt).toISOString() !== payload.access_token_expires_at
    ) {
      return null;
    }
    return {
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      accessTokenExpiresAt: expiresAt,
    };
  } catch {
    return null;
  }
}

export function serializeBffCredentialPayload(input: {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
}): Buffer {
  if (
    !input ||
    typeof input.accessToken !== "string" ||
    input.accessToken.length < 1 ||
    input.accessToken.length > 16_384 ||
    typeof input.refreshToken !== "string" ||
    input.refreshToken.length < 43 ||
    input.refreshToken.length > 128 ||
    !Number.isSafeInteger(input.accessTokenExpiresAt) ||
    input.accessTokenExpiresAt < 1
  ) {
    throw new Error("BFF credential payload is invalid");
  }
  return Buffer.from(
    JSON.stringify({
      version: 1,
      access_token: input.accessToken,
      refresh_token: input.refreshToken,
      access_token_expires_at: new Date(input.accessTokenExpiresAt).toISOString(),
    }),
    "utf8",
  );
}
