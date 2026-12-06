import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

let devFallbackSecret: string | null = null;

/**
 * Resolve the server-side HMAC signing secret.
 * Production fails fast if SESSION_SECRET is missing; non-production generates
 * a per-process ephemeral secret if unset.
 */
export function getSessionSecret(): string {
  const configured = process.env.SESSION_SECRET?.trim();
  if (configured) return configured;

  if (process.env.NODE_ENV === "production") {
    throw new Error("SESSION_SECRET environment variable is required in production");
  }

  if (!devFallbackSecret) {
    devFallbackSecret = randomBytes(32).toString("hex");
  }
  return devFallbackSecret;
}

export interface SessionClaims {
  sessionId: string;
  expiresAt: number; // Unix epoch seconds
}

export interface IssuedSession {
  token: string;
  sessionId: string;
  expiresAt: number;
}

export function issueSessionToken(
  secret = getSessionSecret(),
  ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
  nowSeconds = Math.floor(Date.now() / 1000),
): IssuedSession {
  const sessionId = randomUUID();
  const expiresAt = nowSeconds + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ sid: sessionId, exp: expiresAt }), "utf8").toString(
    "base64url",
  );
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return {
    token: `${payload}.${sig}`,
    sessionId,
    expiresAt,
  };
}

export function verifySessionToken(
  token: string,
  secret = getSessionSecret(),
  nowSeconds = Math.floor(Date.now() / 1000),
): SessionClaims | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return null;

  const expectedSig = createHmac("sha256", secret).update(payloadB64).digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sigB64, "base64url");
  } catch {
    return null;
  }

  if (providedSig.length !== expectedSig.length) return null;
  if (!timingSafeEqual(providedSig, expectedSig)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object") return null;
  const { sid, exp } = parsed as { sid?: unknown; exp?: unknown };
  if (typeof sid !== "string" || sid.length === 0) return null;
  if (typeof exp !== "number" || !Number.isFinite(exp)) return null;
  if (exp <= nowSeconds) return null;

  return { sessionId: sid, expiresAt: exp };
}
