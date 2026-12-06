import type {
  RunDetail,
  RunStatus,
  SystemStats,
  WorkflowPlan,
  WorkflowPreset,
  WorkflowRunRow,
} from "./types";

const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/$/, "");
const SESSION_STORAGE_KEY = "latchline_session_token";
let pendingSessionPromise: Promise<string> | null = null;

function apiUrl(path: string): string {
  return `${API_BASE}${path}`;
}

async function createAnonymousSession(): Promise<string> {
  let res: Response;
  try {
    res = await fetch(apiUrl("/api/session"), { method: "POST" });
  } catch {
    throw new Error("Cannot reach Latchline API. Check that the backend server is running.");
  }
  if (res.status === 429) {
    const retryAfter = res.headers.get("retry-after") ?? "a few";
    throw new Error(`Session rate limit exceeded. Please retry in ${retryAfter}s.`);
  }
  if (!res.ok) {
    throw new Error("Unable to initialize anonymous session.");
  }
  const data = (await res.json()) as { token?: string };
  if (!data.token) {
    throw new Error("Invalid session response from server.");
  }
  sessionStorage.setItem(SESSION_STORAGE_KEY, data.token);
  return data.token;
}

export async function ensureSession(forceRefresh = false): Promise<string> {
  if (!forceRefresh) {
    const existing = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (existing) return existing;
  } else {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  }

  if (!pendingSessionPromise) {
    pendingSessionPromise = createAnonymousSession().finally(() => {
      pendingSessionPromise = null;
    });
  }
  return pendingSessionPromise;
}

async function req<T>(
  path: string,
  init?: RequestInit,
  opts: { auth?: boolean; retried?: boolean } = {},
): Promise<T> {
  const useAuth = opts.auth ?? true;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };

  if (useAuth) {
    const token = await ensureSession();
    headers.Authorization = `Bearer ${token}`;
  }

  let res: Response;
  try {
    res = await fetch(apiUrl(path), { ...init, headers });
  } catch {
    throw new Error("Network error: unable to reach Latchline API.");
  }

  if (res.status === 401 && useAuth && !opts.retried) {
    await ensureSession(true);
    return req<T>(path, init, { ...opts, retried: true });
  }

  const text = await res.text();
  let data: Record<string, unknown> = {};
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    data = {};
  }

  if (!res.ok) {
    if (res.status === 404) throw new Error("Workflow not found for this session.");
    if (res.status === 401) throw new Error("Session expired or unauthorized. Please refresh.");
    if (res.status === 429) {
      const retryAfter = res.headers.get("retry-after") ?? "a few";
      throw new Error(`Rate limit exceeded. Please wait ${retryAfter}s and try again.`);
    }
    if (res.status === 409) {
      throw new Error(
        typeof data.error === "string"
          ? `Conflict: ${data.error}`
          : "Workflow state changed concurrently. Refreshing view.",
      );
    }
    throw new Error(
      typeof data.error === "string" ? data.error : `Request failed (${res.status})`,
    );
  }
  return data as T;
}

export function fetchHealth(): Promise<{ ok: boolean; db: boolean; time: string }> {
  return req("/api/health", undefined, { auth: false });
}

export function fetchStats(): Promise<SystemStats> {
  return req("/api/stats");
}

export function fetchTasksAndPresets(): Promise<{ tasks: string[]; presets: WorkflowPreset[] }> {
  return req("/api/tasks", undefined, { auth: false });
}

export function fetchRuns(status?: RunStatus): Promise<{ runs: WorkflowRunRow[]; total: number }> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : "";
  return req(`/api/runs${qs}`);
}

export function fetchRunDetail(id: string): Promise<RunDetail> {
  return req(`/api/runs/${id}`);
}

export function createRun(name: string, plan: WorkflowPlan): Promise<{ id: string }> {
  return req("/api/runs", {
    method: "POST",
    body: JSON.stringify({ name, plan }),
  });
}

export function approveStep(
  runId: string,
  stepId: string,
  approved: boolean,
): Promise<{ ok: boolean }> {
  return req(`/api/runs/${runId}/steps/${encodeURIComponent(stepId)}/approve`, {
    method: "POST",
    body: JSON.stringify({ approved }),
  });
}

export function retryRunFromStep(runId: string, fromStepId: string): Promise<{ ok: boolean }> {
  return req(`/api/runs/${runId}/retry`, {
    method: "POST",
    body: JSON.stringify({ fromStepId }),
  });
}

export function cancelRunById(runId: string): Promise<{ cancelled: boolean }> {
  return req(`/api/runs/${runId}/cancel`, {
    method: "POST",
  });
}

export function subscribeRunStream(
  runId: string,
  onSnapshot: (detail: RunDetail) => void,
  onError?: (message: string) => void,
  onClose?: () => void,
): () => void {
  const ac = new AbortController();

  const connect = async (retried = false) => {
    try {
      const token = await ensureSession(retried);
      const res = await fetch(apiUrl(`/api/runs/${runId}/stream`), {
        headers: { Authorization: `Bearer ${token}` },
        signal: ac.signal,
      });
      if (res.status === 401 && !retried) {
        await connect(true);
        return;
      }
      if (res.status === 429) {
        const retryAfter = res.headers.get("retry-after") ?? "5";
        onError?.(`Too many live streams open. Retrying or wait ${retryAfter}s.`);
        return;
      }
      if (res.status === 404) {
        onError?.("Workflow not found for this session.");
        return;
      }
      if (!res.ok || !res.body) {
        onError?.(`Stream connection failed (${res.status}).`);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let lastKey = "";

      while (!ac.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) {
          onClose?.();
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          const lines = frame.split("\n");
          let eventType = "message";
          let dataLine = "";
          for (const line of lines) {
            if (line.startsWith("event:")) eventType = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
          }
          if (eventType === "snapshot" && dataLine) {
            try {
              const parsed = JSON.parse(dataLine) as RunDetail;
              const key = `${parsed.run.updated_at}:${parsed.events.length}:${parsed.traces.length}`;
              if (key !== lastKey) {
                lastKey = key;
                onSnapshot(parsed);
              }
            } catch {
              // ignore malformed snapshot
            }
          }
        }
      }
    } catch {
      if (!ac.signal.aborted) {
        onError?.("Live stream interrupted.");
      }
    }
  };

  void connect();
  return () => ac.abort();
}
