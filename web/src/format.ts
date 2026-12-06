const STATUS_LABELS: Record<string, string> = {
  all: "All",
  running: "Running",
  continuing: "Continuing",
  awaiting_approval: "Awaiting Approval",
  awaiting_children: "Awaiting Children",
  completed: "Completed",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
  claimed: "Claimed",
  queued: "Queued",
  skipped: "Skipped",
  dead_letter: "Dead Letter",
  pending: "Pending",
};

export function formatStatus(status: string): string {
  return STATUS_LABELS[status] ?? status.replace(/_/g, " ");
}

export function formatWorkerCount(count: number): string {
  return `${count} active ${count === 1 ? "worker" : "workers"}`;
}

export function formatDurationMs(startIso: string, endIso: string | null): string {
  if (!endIso) return "—";
  const ms = Math.max(0, new Date(endIso).getTime() - new Date(startIso).getTime());
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}
