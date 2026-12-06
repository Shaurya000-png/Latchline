import type { RunStatus, SystemStats } from "../types";

interface HealthStripProps {
  stats: SystemStats | null;
  loading: boolean;
}

export function HealthStrip({ stats, loading }: HealthStripProps) {
  const sumStatuses = (keys: RunStatus[]): string => {
    if (loading && !stats) return "…";
    if (!stats) return "—";
    return String(keys.reduce((acc, k) => acc + (stats.runsByStatus[k] ?? 0), 0));
  };

  const total =
    loading && !stats
      ? "…"
      : stats
        ? String(Object.values(stats.runsByStatus).reduce((a, b) => a + b, 0))
        : "—";

  const sideEffects =
    loading && !stats ? "…" : stats ? String(stats.totalSideEffects) : "—";

  const segments = [
    { label: "Total Runs", value: total, tone: "default" },
    { label: "Running", value: sumStatuses(["running", "continuing"]), tone: "accent" },
    { label: "Pending Approval", value: sumStatuses(["awaiting_approval"]), tone: "warning" },
    { label: "Completed", value: sumStatuses(["completed"]), tone: "success" },
    { label: "Failed", value: sumStatuses(["failed"]), tone: "danger" },
    { label: "Side Effects", value: sideEffects, tone: "default" },
  ] as const;

  return (
    <section className="health-strip" aria-label="Operational health summary">
      {segments.map((seg) => (
        <div key={seg.label} className="health-segment">
          <span className="health-label">{seg.label}</span>
          <span className={`health-value tabular health-tone-${seg.tone}`}>{seg.value}</span>
        </div>
      ))}
    </section>
  );
}
