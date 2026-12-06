import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Db } from "../db.js";
import { startRun } from "../engine.js";
import { getRunDetail, getRunStreamCursor, getSystemStats, listRuns } from "../queries.js";
import { cancelRun, resumeApproval, retryRun } from "../resume.js";
import { getRun } from "../state.js";
import { listTasks } from "../task-registry.js";
import type { RunStatus } from "../types.js";
import {
  DEFAULT_RATE_LIMITS,
  getClientIp,
  MemoryRateLimitStore,
  type RateLimitRule,
  type RateLimitStore,
} from "./rate-limit.js";
import { getSessionSecret, issueSessionToken, verifySessionToken, type SessionClaims } from "./session.js";
import { WORKFLOW_PRESETS } from "./templates.js";
import { PlanValidationError, validateWorkflowPlan } from "./validate-plan.js";

const VALID_STATUSES = new Set<RunStatus>([
  "running",
  "continuing",
  "awaiting_approval",
  "completed",
  "failed",
  "cancelled",
]);

const TERMINAL_RUN_STATUSES = new Set<RunStatus>(["completed", "failed", "cancelled"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_DEV_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];

export interface ApiServerOptions {
  allowedOrigins?: string[];
  sessionSecret?: string;
  trustProxy?: boolean;
  rateLimitStore?: RateLimitStore;
  rateLimits?: Partial<typeof DEFAULT_RATE_LIMITS>;
  maxSsePerSession?: number;
  maxSseGlobal?: number;
  ssePollMs?: number;
}

export function parseCorsOrigins(raw = process.env.CORS_ORIGIN): string[] {
  const configured = raw
    ?.split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  if (process.env.NODE_ENV === "production") {
    if (!configured || configured.length === 0) {
      throw new Error("CORS_ORIGIN environment variable is required in production");
    }
    if (configured.includes("*")) {
      throw new Error("CORS_ORIGIN cannot contain wildcard '*' in production");
    }
    return configured;
  }

  if (!configured || configured.length === 0) {
    return DEFAULT_DEV_ORIGINS;
  }
  if (configured.includes("*")) {
    throw new Error("CORS_ORIGIN cannot contain wildcard '*'");
  }
  return configured;
}

export function redactSecrets(input: unknown): string {
  const text = input instanceof Error ? (input.stack ?? input.message) : String(input);
  return text
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgres://[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9\-_.~+/]+=*/gi, "Bearer [REDACTED]")
    .replace(/(password|secret|token)=([^\s&"']+)/gi, "$1=[REDACTED]");
}

function resolveAllowedOrigin(req: IncomingMessage, allowlist: Set<string>): string | null {
  const origin = req.headers.origin;
  if (!origin || typeof origin !== "string") return null;
  return allowlist.has(origin) ? origin : null;
}

function buildSecurityHeaders(
  req: IncomingMessage,
  allowlist: Set<string>,
  extra: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    ...extra,
  };
  const allowedOrigin = resolveAllowedOrigin(req, allowlist);
  if (allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
    headers.Vary = "Origin";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
  }
  return headers;
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  allowlist: Set<string>,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(
    status,
    buildSecurityHeaders(req, allowlist, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    }),
  );
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 256_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new HttpError(413, "request body too large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
}

function parseStrictNonNegativeInt(raw: string | null, fallback: number, name: string): number {
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(400, `${name} must be a non-negative integer`);
  }
  const val = Number(raw);
  if (!Number.isSafeInteger(val)) {
    throw new HttpError(400, `${name} is out of range`);
  }
  return val;
}

function safeDecodeParam(raw: string, name: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, `invalid ${name} encoding`);
  }
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

function requireSession(req: IncomingMessage, secret: string): SessionClaims {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) {
    throw new HttpError(401, "missing or invalid authorization header");
  }
  const token = auth.slice("Bearer ".length).trim();
  const claims = verifySessionToken(token, secret);
  if (!claims) {
    throw new HttpError(401, "invalid or expired session token");
  }
  return claims;
}

export function createApiServer(db: Db, opts: ApiServerOptions = {}): Server {
  const allowlist = new Set(opts.allowedOrigins ?? parseCorsOrigins());
  const sessionSecret = opts.sessionSecret ?? getSessionSecret();
  const trustProxy = opts.trustProxy ?? process.env.TRUST_PROXY === "true";
  const rateStore = opts.rateLimitStore ?? new MemoryRateLimitStore();
  const limits = { ...DEFAULT_RATE_LIMITS, ...opts.rateLimits };
  const maxSsePerSession = opts.maxSsePerSession ?? 3;
  const maxSseGlobal = opts.maxSseGlobal ?? 25;
  const ssePollMs = opts.ssePollMs ?? 1_200;

  let activeSseGlobal = 0;
  const activeSseBySession = new Map<string, number>();

  const enforceLimit = (key: string, rule: RateLimitRule) => {
    const result = rateStore.consume(key, rule);
    if (!result.allowed) {
      throw new HttpError(429, "rate limit exceeded", {
        "Retry-After": String(result.retryAfterSeconds),
      });
    }
  };

  return createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, buildSecurityHeaders(req, allowlist, {}));
        res.end();
        return;
      }

      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const path = url.pathname;
      const method = req.method ?? "GET";
      const clientIp = getClientIp(req, trustProxy);

      // ---- Public endpoints (health, tasks, session issuance) ---------------
      if (method === "GET" && path === "/api/health") {
        let dbOk = false;
        try {
          await db.query("select 1");
          dbOk = true;
        } catch {
          dbOk = false;
        }
        sendJson(
          req,
          res,
          dbOk ? 200 : 503,
          { ok: dbOk, db: dbOk, time: new Date().toISOString() },
          allowlist,
        );
        return;
      }

      if (method === "GET" && path === "/api/tasks") {
        sendJson(req, res, 200, { tasks: listTasks(), presets: WORKFLOW_PRESETS }, allowlist);
        return;
      }

      if (method === "POST" && path === "/api/session") {
        enforceLimit(`session:ip:${clientIp}`, limits.sessionPerIp);
        const issued = issueSessionToken(sessionSecret);
        sendJson(req, res, 201, issued, allowlist);
        return;
      }

      // ---- All routes below require a valid session -------------------------
      const session = requireSession(req, sessionSecret);

      if (method === "GET" && path === "/api/stats") {
        const stats = await getSystemStats(db, session.sessionId);
        sendJson(req, res, 200, stats, allowlist);
        return;
      }

      // ---- List & create runs -----------------------------------------------
      if (method === "GET" && path === "/api/runs") {
        const statusParam = url.searchParams.get("status");
        let status: RunStatus | undefined;
        if (statusParam) {
          if (!VALID_STATUSES.has(statusParam as RunStatus)) {
            throw new HttpError(400, "invalid status filter");
          }
          status = statusParam as RunStatus;
        }
        const limit = parseStrictNonNegativeInt(url.searchParams.get("limit"), 50, "limit");
        if (limit < 1 || limit > 200) {
          throw new HttpError(400, "limit must be between 1 and 200");
        }
        const offset = parseStrictNonNegativeInt(url.searchParams.get("offset"), 0, "offset");
        const data = await listRuns(db, { status, ownerId: session.sessionId, limit, offset });
        sendJson(req, res, 200, data, allowlist);
        return;
      }

      if (method === "POST" && path === "/api/runs") {
        enforceLimit(`runs:ip:${clientIp}`, limits.createRunPerIp);
        enforceLimit(`runs:sess:${session.sessionId}`, limits.createRunPerSession);

        const body = (await readJsonBody(req)) as { name?: unknown; plan?: unknown };
        let validated;
        try {
          validated = validateWorkflowPlan(body.name, body.plan);
        } catch (err) {
          if (err instanceof PlanValidationError) {
            throw new HttpError(400, err.message);
          }
          throw err;
        }

        const id = await startRun(db, validated.name, validated.plan, {
          async: true,
          ownerId: session.sessionId,
        });
        sendJson(req, res, 201, { id }, allowlist);
        return;
      }

      // ---- Run detail & actions (owner-scoped) ------------------------------
      const runMatch = path.match(/^\/api\/runs\/([^/]+)$/);
      if (method === "GET" && runMatch) {
        const id = runMatch[1]!;
        if (!UUID_RE.test(id)) throw new HttpError(400, "invalid run id");
        const detail = await getRunDetail(db, id, session.sessionId);
        if (!detail) throw new HttpError(404, "run not found");
        sendJson(req, res, 200, detail, allowlist);
        return;
      }

      const approveMatch = path.match(/^\/api\/runs\/([^/]+)\/steps\/([^/]+)\/approve$/);
      if (method === "POST" && approveMatch) {
        enforceLimit(`mut:ip:${clientIp}`, limits.mutationPerIp);
        enforceLimit(`mut:sess:${session.sessionId}`, limits.mutationPerSession);

        const [, id, rawStepId] = approveMatch;
        if (!UUID_RE.test(id!)) throw new HttpError(400, "invalid run id");
        const stepId = safeDecodeParam(rawStepId!, "step id");

        const body = (await readJsonBody(req)) as { approved?: unknown };
        if (typeof body.approved !== "boolean") {
          throw new HttpError(400, "approved must be a boolean");
        }
        try {
          await resumeApproval(db, id!, stepId, body.approved, session.sessionId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          if (msg.includes("no such run")) throw new HttpError(404, "run not found");
          if (msg.includes("no step awaiting approval") || msg.includes("approval conflict")) {
            throw new HttpError(409, "step is not awaiting approval");
          }
          throw err;
        }
        sendJson(req, res, 200, { ok: true }, allowlist);
        return;
      }

      const retryMatch = path.match(/^\/api\/runs\/([^/]+)\/retry$/);
      if (method === "POST" && retryMatch) {
        enforceLimit(`mut:ip:${clientIp}`, limits.mutationPerIp);
        enforceLimit(`mut:sess:${session.sessionId}`, limits.mutationPerSession);

        const id = retryMatch[1]!;
        if (!UUID_RE.test(id)) throw new HttpError(400, "invalid run id");
        const body = (await readJsonBody(req)) as { fromStepId?: unknown };
        if (typeof body.fromStepId !== "string" || !body.fromStepId.trim()) {
          throw new HttpError(400, "fromStepId must be a non-empty string");
        }
        try {
          await retryRun(db, id, body.fromStepId.trim(), session.sessionId);
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          if (msg.includes("no such run")) throw new HttpError(404, "run not found");
          if (msg.includes("retry requires a failed run")) {
            throw new HttpError(409, "retry requires a failed run");
          }
          if (msg.includes("unknown step")) {
            throw new HttpError(400, "unknown step");
          }
          throw err;
        }
        sendJson(req, res, 200, { ok: true }, allowlist);
        return;
      }

      const cancelMatch = path.match(/^\/api\/runs\/([^/]+)\/cancel$/);
      if (method === "POST" && cancelMatch) {
        enforceLimit(`mut:ip:${clientIp}`, limits.mutationPerIp);
        enforceLimit(`mut:sess:${session.sessionId}`, limits.mutationPerSession);

        const id = cancelMatch[1]!;
        if (!UUID_RE.test(id)) throw new HttpError(400, "invalid run id");
        const owned = await getRun(db, id, session.sessionId);
        if (!owned) throw new HttpError(404, "run not found");
        const cancelled = await cancelRun(db, id, session.sessionId);
        sendJson(req, res, 200, { cancelled }, allowlist);
        return;
      }

      // ---- SSE live stream for a run (owner-scoped) -------------------------
      const streamMatch = path.match(/^\/api\/runs\/([^/]+)\/stream$/);
      if (method === "GET" && streamMatch) {
        enforceLimit(`sse:ip:${clientIp}`, limits.ssePerIp);
        enforceLimit(`sse:sess:${session.sessionId}`, limits.ssePerSession);

        const id = streamMatch[1]!;
        if (!UUID_RE.test(id)) throw new HttpError(400, "invalid run id");

        const sessCount = activeSseBySession.get(session.sessionId) ?? 0;
        if (sessCount >= maxSsePerSession || activeSseGlobal >= maxSseGlobal) {
          throw new HttpError(429, "too many concurrent streams", { "Retry-After": "5" });
        }

        const initial = await getRunDetail(db, id, session.sessionId);
        if (!initial) throw new HttpError(404, "run not found");

        res.writeHead(
          200,
          buildSecurityHeaders(req, allowlist, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
            Connection: "keep-alive",
          }),
        );

        const sendEvent = (event: string, data: unknown) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        sendEvent("snapshot", initial);

        // If already terminal, close immediately without starting polling timers.
        if (TERMINAL_RUN_STATUSES.has(initial.run.status)) {
          res.end();
          return;
        }

        activeSseGlobal++;
        activeSseBySession.set(session.sessionId, sessCount + 1);

        let lastUpdated = initial.run.updated_at.toISOString();
        let lastEventCount = initial.events.length;
        let lastTraceCount = initial.traces.length;
        let closed = false;

        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(pollTimer);
          clearInterval(keepaliveTimer);
          activeSseGlobal = Math.max(0, activeSseGlobal - 1);
          const cur = activeSseBySession.get(session.sessionId) ?? 0;
          if (cur <= 1) activeSseBySession.delete(session.sessionId);
          else activeSseBySession.set(session.sessionId, cur - 1);
        };

        const pollTimer = setInterval(async () => {
          if (closed) return;
          try {
            const cursor = await getRunStreamCursor(db, id, session.sessionId);
            if (!cursor) {
              cleanup();
              res.end();
              return;
            }
            if (
              cursor.updatedAt !== lastUpdated ||
              cursor.eventCount !== lastEventCount ||
              cursor.traceCount !== lastTraceCount
            ) {
              const detail = await getRunDetail(db, id, session.sessionId);
              if (!detail || closed) return;
              lastUpdated = detail.run.updated_at.toISOString();
              lastEventCount = detail.events.length;
              lastTraceCount = detail.traces.length;
              sendEvent("snapshot", detail);

              if (TERMINAL_RUN_STATUSES.has(detail.run.status)) {
                cleanup();
                res.end();
              }
            }
          } catch {
            // transient poll error; next tick recovers
          }
        }, ssePollMs);

        const keepaliveTimer = setInterval(() => {
          if (!closed) res.write(": keepalive\n\n");
        }, 15_000);

        req.on("close", cleanup);
        res.on("close", cleanup);
        return;
      }

      sendJson(req, res, 404, { error: "not found" }, allowlist);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(req, res, err.status, { error: err.message }, allowlist, err.headers);
        return;
      }
      console.error("[api] unhandled error:", redactSecrets(err));
      sendJson(req, res, 500, { error: "internal server error" }, allowlist);
    }
  });
}
