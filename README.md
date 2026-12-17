# Latchline

**Workflows that survive failure.**

Latchline is a PostgreSQL-backed durable workflow orchestration platform designed to execute complex, multi-step workflows reliably—even when workers crash, processes restart, or individual tasks fail.

It combines DAG-based execution, persistent job coordination, lease-based recovery, retries, idempotent side effects, human approvals, and AI agent execution into a single observable system—without Redis, external message brokers, or a separate orchestrator cluster.

- **Live Dashboard:** https://latchline-web.onrender.com
- **Backend Health Endpoint:** https://latchline-backend.onrender.com/api/health

---

## Why Latchline

Distributed workflow systems fail in predictable ways: workers get `SIGKILL`ed mid-task, network partitions leave leases stale, parallel branches race against cancellation or failure, and retries risk duplicating external side effects. Latchline solves these problems by treating PostgreSQL as the single transactional source of truth and designing workers to be stateless, replaceable, and fenceable.

---

## Core Capabilities

| Capability | Engineering Problem Solved | How Latchline Implements It |
|---|---|---|
| **Durable DAG Scheduling** | Coordinating dependent steps without in-memory orchestrator state | Topological level scheduling (`depends_on`) with strict plan validation, cycle rejection, and durable `workflow_runs` / `step_executions` state. |
| **Atomic Job Queue** | Avoiding double-execution across concurrent workers without an external broker | Queue claiming via `SELECT ... FOR UPDATE SKIP LOCKED` (`claim_jobs()`), transitioning claimed steps atomically. |
| **Leases, Heartbeats & Fencing** | Detecting dead workers and blocking zombie writes after lease reclamation | Time-boxed leases renewed by worker heartbeats, reclaimed by `reclaim_expired()`, and protected by fencing tokens and pre-execution row locks. |
| **Automatic & Run-Level Retries** | Recovering from both transient glitches and hard step failures | Transient errors requeue with exponential backoff (`retries + 1`); operators can retry failed runs from a chosen step while preserving prior attempts as an audit trail. |
| **Fan-Out / Fan-In Execution** | Scaling parallel item processing and reliably converging downstream steps | `for_each` steps expand into batched `for_each_iteration` child jobs and converge via `runContinuation()` and `finalizerSweep()`. |
| **Idempotent Side Effects** | Preventing duplicate external writes across crash-and-retry re-executions | Boundary idempotency keys persisted in `side_effects` ensure each external effect is committed at most once. |
| **Human-in-the-Loop Approvals** | Pausing workflows for hours or days without holding worker processes | `approval` steps park runs cleanly in PostgreSQL with zero held workers and resume or fail on operator `Approve` / `Reject`. |
| **Terminal-State & Cancel Safety** | Preventing parallel branches or late child inserts from mutating a failed/cancelled run | `trg_cascade_cancel` and `trg_guard_step_execution_insert` atomically terminalize active siblings, preserve the root failure, and block late inserts. |
| **Append-Only History & Live SSE** | Delivering real-time UI updates without losing out-of-order concurrent commits | Trigger-emitted `step_execution_events` (`trg_emit_step_execution_event`) paired with full-snapshot SSE streams (`/api/runs/:id/stream`). |
| **AI Agent Execution & Traces** | Making multi-step tool-calling agents inspectable and crash-recoverable | `agent` steps record `agent_traces` and `agent_tool_ledger` entries, enabling mid-thought rehydration after worker restarts. |
| **Auth & Ownership Isolation** | Safely exposing a multi-tenant public workspace without login friction | Signed HMAC-SHA256 anonymous session tokens scope all run queries, mutations, and SSE streams by `owner_id`, backed by strict input validation and rate limiting. |
| **Operations Dashboard** | Debugging complex DAGs, retries, and traces without querying SQL directly | React + TypeScript UI with an Operational Health Strip, collapsible sidebar, SVG-connected DAG, step/attempt inspector, chronological event timeline, and Agent Flight Recorder. |

---

## Architecture Overview

Latchline separates concerns into three independent backend roles—**API**, **Worker**, and **Sweeper**—all coordinating through PostgreSQL. In production on Render's free tier, a lightweight process supervisor (`src/combined-main.ts`) runs all three roles in a single service with signal forwarding and `SIGKILL` escalation; in local development or scaled deployments, each role runs as its own process.

```mermaid
flowchart LR
    UI["React + Vite Frontend"] -->|REST + SSE| API["Node.js HTTP API"]
    API -->|Queries & Mutations| PG[("PostgreSQL<br/>State, Queue, Events, Traces")]
    API -->|startRun / advance| ENG["Workflow Engine"]
    ENG -->|Read / CAS Write| PG
    W1["Worker Process(es)"] -->|claim_jobs / Heartbeat / Complete| PG
    W1 -->|Continuation Poke| ENG
    SW["Sweeper Process"] -->|reclaim_expired / finalizerSweep| PG
    PG -->|trg_emit_step_execution_event| EV[("step_execution_events")]
    PG -->|getRunStreamCursor + getRunDetail| API
```

---

## Technology Stack

| Layer | Technology |
|---|---|
| Frontend | React 19, Vite 6, TypeScript, Lucide React |
| Backend / Engine | Node.js (`>= 20`), TypeScript, `tsx`, native `node:http` |
| Database | PostgreSQL 16 (`pg` connection pool, SQL triggers & PL/pgSQL functions) |
| Testing | Node.js built-in test runner (`node:test`, `node:assert/strict`) |
| CI | GitHub Actions (`ubuntu-latest`, PostgreSQL 16 service container) |
| Live Hosting | Render (Static Site + Free Web Service) and Neon (PostgreSQL 16) |

---

## Live Deployment

Latchline is deployed and publicly accessible:

- **Frontend Dashboard:** https://latchline-web.onrender.com
- **Backend Health Check:** https://latchline-backend.onrender.com/api/health

> **Note:** The hosted backend runs on Render's free tier (`latchline-backend`) backed by Neon PostgreSQL (`latchline-prod`). After ~15 minutes of inactivity, Render spins the web service down; the first request after idle wake-up may take 30–50 seconds while the API, Worker, and Sweeper processes start and the sweeper reclaims any expired leases.

---

## Local Setup

### Prerequisites

- Node.js `>= 20`
- npm
- Docker Desktop (or a local PostgreSQL 16 instance)

### 1. Clone and install dependencies

```bash
git clone https://github.com/Shaurya000-png/Latchline.git
cd Latchline
npm install
npm --prefix web install
```

### 2. Configure environment variables

Copy `.env.example` to `.env` (or export variables in your shell):

```bash
cp .env.example .env
```

See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for the full variable reference.

### 3. Start PostgreSQL and apply migrations

```bash
npm run db:up
npm run db:migrate
```

*(To reset the local disposable database schema from scratch during development, run `npm run db:reset` followed by `npm run db:migrate`. `db:reset` enforces safety guards that reject production and remote Neon hosts.)*

### 4. Start the services

Run each component in its own terminal (or run `npm run start:combined` to start API, Worker, and Sweeper together):

```bash
# Terminal 1 — HTTP API & SSE server (http://localhost:3001)
npm run api

# Terminal 2 — Background worker (claim & execute queue jobs)
npm run worker

# Terminal 3 — Background sweeper (reclaim expired leases & stalled fan-ins)
npm run sweeper

# Terminal 4 — Vite frontend dev server (http://localhost:5173)
npm run web:dev
```

### 5. Run verification commands

```bash
# Full automated test suite (stop background worker/sweeper processes first so they do not claim test jobs)
npm test

# TypeScript typecheck
npm run typecheck

# Frontend production build
npm --prefix web run build
```

---

## Verification & Local Benchmark Results

All measurements below are from **local controlled test and benchmark runs** against disposable local PostgreSQL (not production Render/Neon metrics):

- **Automated test suite (`npm test`)**: **79/79 tests passed** (`0` failed, `0` skipped) covering API security, session ownership isolation, state-mutation chokepoints, supervisor signal/escalation handling, atomic worker authorization, failed-run terminalization, SSE snapshot delivery, event chronology, retries, fan-out, and `SIGKILL` chaos recovery.
- **Distributed chaos benchmark** (`benchmarks/chaos/run.ts`, `benchmarks/chaos/results/chaos-40x3.json`):
  - **120/120 workflows completed** across 3 consecutive 40-workflow trials (`40/40` per trial).
  - **12 worker process `SIGKILL` terminations** injected mid-execution.
  - **42 task recoveries** completed across surviving and replacement workers.
  - **360/360 expected side effects** recorded exactly once (zero missing or duplicate effects).
- **Local throughput benchmark** (`benchmarks/run.ts`, [docs/BENCHMARKS.md](docs/BENCHMARKS.md)):
  - **170.80 workflows/sec** median throughput (`559.88 ms` p50 latency, `843.97 ms` p95 latency) across 5 measured trials of 1,000 `prepare -> crunch(4 items) -> summarize` workflows (`4` workers, `batchSize=8`, `PG_POOL_MAX=5`).

---

## Documentation

- [Architecture Guide](docs/ARCHITECTURE.md)
- [Configuration Reference](docs/CONFIGURATION.md)
- [Operations Runbook](docs/OPERATIONS.md)
- [Deployment Guide (Render & Neon)](docs/DEPLOYMENT.md)
- [Deployment Readiness Checklist](docs/DEPLOYMENT_CHECKLIST.md)
- [Benchmark Methodology](docs/BENCHMARKS.md)
- [Design System](DESIGN.md)

---

## License and Attribution

Licensed under the [MIT License](LICENSE) (`Copyright (c) 2026 Larry Galan`).

Latchline's early engine design drew inspiration from the open-source [durable-workflow-engine](https://github.com/ltg220/durable-workflow-engine) project.
