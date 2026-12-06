import type { IncomingMessage } from "node:http";

export interface RateLimitRule {
  maxRequests: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

/**
 * Pluggable rate-limit store interface so a shared store (e.g. Postgres/Redis)
 * can replace the process-local store when scaling to multiple API instances.
 */
export interface RateLimitStore {
  consume(key: string, rule: RateLimitRule, nowMs?: number): RateLimitResult;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * Bounded in-memory fixed-window rate limiter.
 * Note: Process-local only — does not enforce shared limits across multiple
 * API server replicas.
 */
export class MemoryRateLimitStore implements RateLimitStore {
  private buckets = new Map<string, Bucket>();
  private ops = 0;

  constructor(private readonly maxKeys = 10_000) {}

  consume(key: string, rule: RateLimitRule, nowMs = Date.now()): RateLimitResult {
    this.ops++;
    if (this.ops % 256 === 0 || this.buckets.size >= this.maxKeys) {
      this.prune(nowMs);
    }

    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= nowMs) {
      if (this.buckets.size >= this.maxKeys) {
        // Evict oldest key to keep map strictly bounded.
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      this.buckets.set(key, { count: 1, resetAt: nowMs + rule.windowMs });
      return {
        allowed: true,
        retryAfterSeconds: 0,
        remaining: Math.max(0, rule.maxRequests - 1),
      };
    }

    if (existing.count >= rule.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - nowMs) / 1000));
      return {
        allowed: false,
        retryAfterSeconds,
        remaining: 0,
      };
    }

    existing.count += 1;
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, rule.maxRequests - existing.count),
    };
  }

  private prune(nowMs: number): void {
    for (const [k, b] of this.buckets) {
      if (b.resetAt <= nowMs) {
        this.buckets.delete(k);
      }
    }
  }
}

export interface RateLimitConfig {
  sessionPerIp: RateLimitRule;
  createRunPerSession: RateLimitRule;
  createRunPerIp: RateLimitRule;
  mutationPerSession: RateLimitRule;
  mutationPerIp: RateLimitRule;
  ssePerSession: RateLimitRule;
  ssePerIp: RateLimitRule;
}

export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  sessionPerIp: { maxRequests: 15, windowMs: 60_000 },
  createRunPerSession: { maxRequests: 15, windowMs: 60_000 },
  createRunPerIp: { maxRequests: 30, windowMs: 60_000 },
  mutationPerSession: { maxRequests: 40, windowMs: 60_000 },
  mutationPerIp: { maxRequests: 80, windowMs: 60_000 },
  ssePerSession: { maxRequests: 15, windowMs: 60_000 },
  ssePerIp: { maxRequests: 30, windowMs: 60_000 },
};

export function getClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    const first = Array.isArray(xff) ? xff[0] : xff?.split(",")[0];
    const trimmed = first?.trim();
    if (trimmed) return trimmed;
  }
  return req.socket.remoteAddress ?? "unknown";
}
