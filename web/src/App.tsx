import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Layers,
  LayoutDashboard,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  approveStep,
  cancelRunById,
  createRun,
  ensureSession,
  fetchHealth,
  fetchRunDetail,
  fetchRuns,
  fetchStats,
  fetchTasksAndPresets,
  retryRunFromStep,
  subscribeRunStream,
} from "./api";
import { LaunchModal } from "./components/LaunchModal";
import { OverviewDashboard } from "./components/OverviewDashboard";
import { RunDetail } from "./components/RunDetail";
import { formatStatus, formatWorkerCount } from "./format";
import type {
  RunDetail as RunDetailData,
  RunStatus,
  SystemStats,
  WorkflowPlan,
  WorkflowPreset,
  WorkflowRunRow,
} from "./types";

const SIDEBAR_STORAGE_KEY = "latchline_sidebar_collapsed";

const STATUS_FILTERS: (RunStatus | "all")[] = [
  "all",
  "running",
  "continuing",
  "awaiting_approval",
  "completed",
  "failed",
  "cancelled",
];

function readCollapsedPreference(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function App() {
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsedPreference);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 1024 : false,
  );

  const sidebarRef = useRef<HTMLElement | null>(null);
  const drawerCloseBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasDrawerOpenRef = useRef<boolean>(false);

  const [healthy, setHealthy] = useState<boolean | null>(null);
  const [stats, setStats] = useState<SystemStats | null>(null);
  const [presets, setPresets] = useState<WorkflowPreset[]>([]);
  const [runs, setRuns] = useState<WorkflowRunRow[]>([]);
  const [loadingRuns, setLoadingRuns] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [filter, setFilter] = useState<RunStatus | "all">("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RunDetailData | null>(null);
  const [loadingDetail, setLoadingDetail] = useState<boolean>(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [showLaunch, setShowLaunch] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIDEBAR_STORAGE_KEY, String(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1023px)");
    const onChange = () => {
      setIsCompactViewport(mq.matches);
      if (!mq.matches) setDrawerOpen(false);
    };
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Mobile drawer: lock background scroll, trap Tab focus, Escape to close, restore focus.
  useEffect(() => {
    if (drawerOpen) {
      wasDrawerOpenRef.current = true;
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      drawerCloseBtnRef.current?.focus();

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          setDrawerOpen(false);
          return;
        }
        if (e.key === "Tab" && sidebarRef.current) {
          const focusables = sidebarRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
          );
          if (focusables.length === 0) return;
          const first = focusables[0]!;
          const last = focusables[focusables.length - 1]!;
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      };

      window.addEventListener("keydown", onKeyDown);
      return () => {
        document.body.style.overflow = prevOverflow;
        window.removeEventListener("keydown", onKeyDown);
      };
    } else if (wasDrawerOpenRef.current) {
      wasDrawerOpenRef.current = false;
      mobileMenuBtnRef.current?.focus();
    }
  }, [drawerOpen]);

  const loadDashboard = useCallback(
    async (manual = false) => {
      if (manual) setRefreshing(true);
      try {
        await ensureSession();
        const [h, r, s] = await Promise.all([
          fetchHealth().catch(() => ({ ok: false })),
          fetchRuns(filter === "all" ? undefined : filter),
          fetchStats().catch(() => null),
        ]);
        setHealthy(h.ok);
        setRuns(r.runs);
        setStats(s);
        setError(null);
      } catch (err) {
        setHealthy(false);
        setError(err instanceof Error ? err.message : "Failed to load dashboard data.");
      } finally {
        setLoadingRuns(false);
        if (manual) setRefreshing(false);
      }
    },
    [filter],
  );

  useEffect(() => {
    void fetchTasksAndPresets()
      .then((d) => setPresets(d.presets))
      .catch(() => {});
  }, []);

  useEffect(() => {
    void loadDashboard();
    const t = setInterval(() => {
      if (!document.hidden) void loadDashboard();
    }, 5000);
    return () => clearInterval(t);
  }, [loadDashboard]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      setStreamError(null);
      setLoadingDetail(false);
      return;
    }

    setLoadingDetail(true);
    setStreamError(null);

    const unsub = subscribeRunStream(
      selectedId,
      (snapshot) => {
        setDetail(snapshot);
        setLoadingDetail(false);
        setStreamError(null);
        setRuns((prev) =>
          prev.map((r) => (r.id === snapshot.run.id ? snapshot.run : r)),
        );
      },
      (msg) => {
        setStreamError(msg);
        setLoadingDetail(false);
      },
      () => {
        void loadDashboard();
      },
    );
    return unsub;
  }, [selectedId, loadDashboard]);

  const handleLaunch = async (name: string, plan: WorkflowPlan) => {
    const { id } = await createRun(name, plan);
    await loadDashboard();
    setSelectedId(id);
    setDrawerOpen(false);
  };

  const handleLaunchPreset = async (preset: WorkflowPreset) => {
    await handleLaunch(preset.name, preset.plan);
  };

  const showExpandedContent = isCompactViewport || !collapsed;
  const selectedRunSummary = runs.find((r) => r.id === selectedId) ?? detail?.run ?? null;

  return (
    <div className="app-shell">
      <div
        className={`drawer-backdrop ${drawerOpen ? "open" : ""}`}
        aria-hidden={!drawerOpen}
        onClick={() => setDrawerOpen(false)}
      />

      <aside
        ref={sidebarRef}
        id="latchline-sidebar"
        aria-label="Primary navigation"
        aria-hidden={isCompactViewport && !drawerOpen}
        className={`sidebar ${!isCompactViewport && collapsed ? "collapsed" : ""} ${
          drawerOpen ? "drawer-open" : ""
        }`}
      >
        <div className="sidebar-top">
          {showExpandedContent && (
            <div className="sidebar-brand">
              <ShieldCheck size={18} color="var(--accent)" aria-hidden="true" />
              <span>Latchline</span>
            </div>
          )}

          <button
            type="button"
            className="icon-btn desktop-collapse-btn"
            aria-expanded={!collapsed}
            aria-controls="latchline-sidebar"
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            onClick={toggleCollapsed}
          >
            {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>

          <button
            ref={drawerCloseBtnRef}
            type="button"
            className="icon-btn drawer-close-btn"
            aria-label="Close navigation"
            title="Close navigation"
            onClick={() => setDrawerOpen(false)}
          >
            <X size={16} />
          </button>
        </div>

        <nav className="sidebar-nav" aria-label="Workspace">
          <button
            type="button"
            className={`nav-item ${!selectedId ? "active" : ""}`}
            aria-label="Overview"
            title="Overview"
            onClick={() => {
              setSelectedId(null);
              setDrawerOpen(false);
            }}
          >
            <LayoutDashboard size={15} aria-hidden="true" />
            {showExpandedContent && <span>Overview</span>}
          </button>

          <button
            type="button"
            className="nav-item"
            aria-label="New Run"
            title="New Run"
            onClick={() => {
              setShowLaunch(true);
              setDrawerOpen(false);
            }}
          >
            <Play size={15} aria-hidden="true" />
            {showExpandedContent && <span>New Run</span>}
          </button>

          {!showExpandedContent && (
            <button
              type="button"
              className="nav-item"
              aria-label={`Expand run list (${runs.length})`}
              title={`Session Runs (${runs.length}) — click to expand`}
              onClick={toggleCollapsed}
            >
              <Layers size={15} aria-hidden="true" />
            </button>
          )}
        </nav>

        {showExpandedContent ? (
          <div className="sidebar-section">
            <div className="sidebar-header">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
                  Session Runs ({loadingRuns ? "…" : runs.length})
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 26, height: 26 }}
                  aria-label="Refresh runs"
                  title="Refresh runs"
                  onClick={() => void loadDashboard(true)}
                >
                  <RefreshCw size={12} className={refreshing ? "spin" : undefined} />
                </button>
              </div>
              <div className="filter-row">
                {STATUS_FILTERS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    className={`filter-chip ${filter === s ? "active" : ""}`}
                    onClick={() => setFilter(s)}
                  >
                    {formatStatus(s)}
                  </button>
                ))}
              </div>
            </div>

            <div className="run-list">
              {loadingRuns ? (
                <div style={{ padding: 12, fontSize: 12.5, color: "var(--text-muted)" }}>
                  Loading session workflows...
                </div>
              ) : runs.length === 0 ? (
                <div style={{ padding: 12, fontSize: 12.5, color: "var(--text-muted)" }}>
                  No workflows in this session{filter !== "all" ? ` with status "${formatStatus(filter)}"` : ""}.
                </div>
              ) : (
                runs.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className={`run-item ${selectedId === r.id ? "selected" : ""}`}
                    onClick={() => {
                      setSelectedId(r.id);
                      setDrawerOpen(false);
                    }}
                  >
                    <div className="run-item-top">
                      <span className="run-name">{r.name}</span>
                      <span className={`badge badge-${r.status}`}>{formatStatus(r.status)}</span>
                    </div>
                    <div className="run-meta">
                      <span className="mono">{r.id.slice(0, 8)}</span>
                      <span>{new Date(r.created_at).toLocaleTimeString()}</span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        ) : (
          <div className="rail-runs" aria-label="Recent session runs">
            {runs.slice(0, 8).map((r) => (
              <button
                key={r.id}
                type="button"
                className={`rail-run-btn ${selectedId === r.id ? "selected" : ""}`}
                aria-label={`${r.name} (${formatStatus(r.status)})`}
                title={`${r.name} — ${formatStatus(r.status)} (${r.id.slice(0, 8)})`}
                onClick={() => setSelectedId(r.id)}
              >
                <span className={`status-dot status-dot-${r.status}`} />
              </button>
            ))}
          </div>
        )}
      </aside>

      <div className="main-column">
        <header className="topbar">
          <div className="topbar-left">
            <button
              ref={mobileMenuBtnRef}
              type="button"
              className="icon-btn mobile-menu-btn"
              aria-expanded={drawerOpen}
              aria-controls="latchline-sidebar"
              aria-label="Open navigation"
              title="Open navigation"
              onClick={() => setDrawerOpen(true)}
            >
              <Menu size={18} />
            </button>

            <div className="breadcrumb" aria-label="Current location">
              <span className="breadcrumb-brand">Latchline</span>
              <span className="breadcrumb-brand breadcrumb-sep">/</span>
              {selectedRunSummary ? (
                <>
                  <span>Runs</span>
                  <span className="breadcrumb-sep">/</span>
                  <span className="breadcrumb-current">{selectedRunSummary.name}</span>
                </>
              ) : (
                <span className="breadcrumb-current">Overview</span>
              )}
            </div>
          </div>

          <div className="topbar-right">
            <div className="pill" title="Backend & PostgreSQL health">
              <span className={`dot ${healthy ? "dot-green" : "dot-red"}`} />
              {healthy === null ? "Checking..." : healthy ? "Postgres Connected" : "API / DB Offline"}
            </div>
            <div className="pill" title="Active workers in this cluster">
              <Activity size={13} />
              {stats ? formatWorkerCount(stats.activeWorkers.length) : "Workers: —"}
            </div>
            <button type="button" className="btn btn-primary" onClick={() => setShowLaunch(true)}>
              <Play size={13} />
              New Run
            </button>
          </div>
        </header>

        <main className="content">
          {selectedId ? (
            <>
              {error && (
                <div className="card banner-error" role="alert">
                  {error}
                </div>
              )}
              {streamError && (
                <div className="card banner-warn" role="status">
                  {streamError}
                </div>
              )}
              {loadingDetail && !detail ? (
                <div className="card" style={{ color: "var(--text-muted)", fontSize: 13.5 }}>
                  Loading workflow execution details...
                </div>
              ) : detail ? (
                <RunDetail
                  key={detail.run.id}
                  detail={detail}
                  onApprove={async (stepId, ok) => {
                    try {
                      await approveStep(detail.run.id, stepId, ok);
                    } finally {
                      const fresh = await fetchRunDetail(detail.run.id).catch(() => null);
                      if (fresh) setDetail(fresh);
                      await loadDashboard();
                    }
                  }}
                  onRetry={async (stepId) => {
                    try {
                      await retryRunFromStep(detail.run.id, stepId);
                    } finally {
                      const fresh = await fetchRunDetail(detail.run.id).catch(() => null);
                      if (fresh) setDetail(fresh);
                      await loadDashboard();
                    }
                  }}
                  onCancel={async () => {
                    try {
                      await cancelRunById(detail.run.id);
                    } finally {
                      const fresh = await fetchRunDetail(detail.run.id).catch(() => null);
                      if (fresh) setDetail(fresh);
                      await loadDashboard();
                    }
                  }}
                />
              ) : null}
            </>
          ) : (
            <OverviewDashboard
              runs={runs}
              stats={stats}
              presets={presets}
              loading={loadingRuns}
              refreshing={refreshing}
              error={error}
              onRefresh={() => void loadDashboard(true)}
              onSelectRun={(id) => setSelectedId(id)}
              onLaunchPreset={handleLaunchPreset}
              onOpenCustomLaunch={() => setShowLaunch(true)}
            />
          )}
        </main>
      </div>

      {showLaunch && (
        <LaunchModal
          presets={presets}
          onClose={() => setShowLaunch(false)}
          onSubmit={handleLaunch}
        />
      )}
    </div>
  );
}
