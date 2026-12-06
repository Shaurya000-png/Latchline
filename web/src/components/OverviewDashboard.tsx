import { useState } from "react";
import { ArrowRight, Bot, GitFork, Play, RefreshCw, ShieldAlert } from "lucide-react";
import { formatDurationMs, formatRelativeTime, formatStatus } from "../format";
import type { SystemStats, WorkflowPreset, WorkflowRunRow } from "../types";
import { HealthStrip } from "./HealthStrip";

interface OverviewDashboardProps {
  runs: WorkflowRunRow[];
  stats: SystemStats | null;
  presets: WorkflowPreset[];
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  onRefresh: () => void;
  onSelectRun: (runId: string) => void;
  onLaunchPreset: (preset: WorkflowPreset) => Promise<void>;
  onOpenCustomLaunch: () => void;
}

const FEATURED_PRESET_IDS = ["fanout-pipeline", "approval-gate", "durable-agent"] as const;

function presetIcon(id: string) {
  switch (id) {
    case "fanout-pipeline":
      return <GitFork size={16} color="var(--accent)" aria-hidden="true" />;
    case "approval-gate":
      return <ShieldAlert size={16} color="var(--warning)" aria-hidden="true" />;
    case "durable-agent":
      return <Bot size={16} color="var(--success)" aria-hidden="true" />;
    default:
      return <Play size={16} color="var(--accent)" aria-hidden="true" />;
  }
}

export function OverviewDashboard({
  runs,
  stats,
  presets,
  loading,
  refreshing,
  error,
  onRefresh,
  onSelectRun,
  onLaunchPreset,
  onOpenCustomLaunch,
}: OverviewDashboardProps) {
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const [launchError, setLaunchError] = useState<string | null>(null);

  const featuredPresets = FEATURED_PRESET_IDS.map((id) => presets.find((p) => p.id === id)).filter(
    (p): p is WorkflowPreset => Boolean(p),
  );
  const quickStartList = featuredPresets.length > 0 ? featuredPresets : presets.slice(0, 3);
  const recentRuns = runs.slice(0, 8);

  const handleLaunch = async (preset: WorkflowPreset) => {
    if (launchingId) return;
    setLaunchingId(preset.id);
    setLaunchError(null);
    try {
      await onLaunchPreset(preset);
    } catch (err) {
      setLaunchError(err instanceof Error ? err.message : "Failed to launch preset.");
    } finally {
      setLaunchingId(null);
    }
  };

  return (
    <div className="overview-stack">
      <div className="overview-header">
        <div>
          <h1 className="overview-title">Overview</h1>
          <p className="overview-subtitle">
            Durable execution health, recent workflow activity, and quick-start templates.
          </p>
        </div>
        <div className="actions-row">
          <button
            type="button"
            className="btn"
            disabled={refreshing}
            onClick={onRefresh}
            aria-label="Refresh overview"
          >
            <RefreshCw size={13} className={refreshing ? "spin" : undefined} aria-hidden="true" />
            {refreshing ? "Refreshing..." : "Refresh"}
          </button>
          <button type="button" className="btn btn-primary" onClick={onOpenCustomLaunch}>
            <Play size={13} aria-hidden="true" />
            Custom Workflow
          </button>
        </div>
      </div>

      <HealthStrip stats={stats} loading={loading} />

      {error && (
        <div className="card banner-error overview-error-row" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={onRefresh}>
            Retry
          </button>
        </div>
      )}

      {launchError && (
        <div className="card banner-error" role="alert">
          {launchError}
        </div>
      )}

      {loading && runs.length === 0 ? (
        <section className="panel" aria-label="Recent activity">
          <div className="panel-header">
            <h2 className="panel-title">Recent Activity</h2>
          </div>
          <div className="panel-empty">Loading session workflows...</div>
        </section>
      ) : !error && runs.length === 0 ? (
        <section className="panel" aria-label="Quick start workflows">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">Quick Start</h2>
              <p className="panel-subtitle">
                No workflows in this session yet. Launch a durable template or define a custom DAG.
              </p>
            </div>
            <button type="button" className="btn btn-sm" onClick={onOpenCustomLaunch}>
              Custom JSON
            </button>
          </div>
          <div className="quick-start-grid">
            {quickStartList.map((preset) => (
              <div key={preset.id} className="quick-card">
                <div className="quick-card-head">
                  <span className="quick-icon">{presetIcon(preset.id)}</span>
                  <span className="quick-title">{preset.name}</span>
                </div>
                <p className="quick-desc">{preset.description}</p>
                <div className="quick-card-foot">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={launchingId !== null}
                    onClick={() => void handleLaunch(preset)}
                  >
                    <Play size={12} aria-hidden="true" />
                    {launchingId === preset.id ? "Launching..." : "Launch"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : (
        <>
          <section className="panel" aria-label="Recent activity">
            <div className="panel-header">
              <h2 className="panel-title">Recent Activity</h2>
              <span className="panel-meta tabular">{runs.length} in session</span>
            </div>
            <div className="activity-list">
              {recentRuns.map((run) => {
                const duration = run.completed_at
                  ? formatDurationMs(run.created_at, run.completed_at)
                  : "In progress";
                const cue =
                  run.status === "failed" && run.error_message
                    ? run.error_message
                    : run.status === "awaiting_approval"
                      ? "Waiting for approval"
                      : null;

                return (
                  <button
                    key={run.id}
                    type="button"
                    className="activity-row"
                    onClick={() => onSelectRun(run.id)}
                  >
                    <div className="activity-main">
                      <div className="activity-title-row">
                        <span className="activity-name">{run.name}</span>
                        <span className="mono activity-id">{run.id.slice(0, 8)}</span>
                      </div>
                      {cue && (
                        <div
                          className={`activity-cue ${
                            run.status === "failed" ? "activity-cue-danger" : "activity-cue-warn"
                          }`}
                        >
                          {cue}
                        </div>
                      )}
                    </div>
                    <div className="activity-right">
                      <span className={`badge badge-${run.status}`}>{formatStatus(run.status)}</span>
                      <span className="mono tabular activity-duration">{duration}</span>
                      <span className="tabular activity-time">
                        {formatRelativeTime(run.created_at)}
                      </span>
                      <ArrowRight size={14} className="activity-arrow" aria-hidden="true" />
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {quickStartList.length > 0 && (
            <section className="panel" aria-label="Launch a template">
              <div className="panel-header">
                <h2 className="panel-title">Quick Launch</h2>
                <button type="button" className="btn btn-sm" onClick={onOpenCustomLaunch}>
                  Custom Workflow
                </button>
              </div>
              <div className="quick-start-grid">
                {quickStartList.map((preset) => (
                  <div key={preset.id} className="quick-card">
                    <div className="quick-card-head">
                      <span className="quick-icon">{presetIcon(preset.id)}</span>
                      <span className="quick-title">{preset.name}</span>
                    </div>
                    <p className="quick-desc">{preset.description}</p>
                    <div className="quick-card-foot">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={launchingId !== null}
                        onClick={() => void handleLaunch(preset)}
                      >
                        <Play size={12} aria-hidden="true" />
                        {launchingId === preset.id ? "Launching..." : "Launch"}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
