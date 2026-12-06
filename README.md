# Latchline

**Workflows that survive failure.**

Latchline is a PostgreSQL-backed durable workflow engine designed to execute multi-step workflows reliably across worker failures, retries, concurrent execution, and process restarts. All workflow state, job queues, leases, execution events, idempotency keys, and AI agent traces live in PostgreSQL—without Redis, external message brokers, or a separate orchestrator cluster.

---

## Core Capabilities

- **DAG-based workflow execution**: Dependency-aware topological level scheduling (`depends_on`) with strict plan validation and cycle rejection.
- **PostgreSQL-backed execution state**: Durable `workflow_runs` and `step_executions` persisted in PostgreSQL with atomic compare-and-set state transitions.
- **Independent background workers**: Concurrent worker processes claiming queue work via `SELECT ... FOR UPDATE SKIP LOCKED` (`claim_jobs()`).
- **Lease expiry, heartbeats, and stale-worker fencing**: Time-boxed leases renewed by worker heartbeats and reclaimed by `reclaim_expired()` when workers crash or stall; stale workers cannot overwrite reclaimed or terminalized steps.
- **Automatic and run-level retries**: Transient worker failures requeue with exponential backoff (`retries + 1`); operators can retry failed runs from a chosen step, preserving prior attempts as an audit trail.
- **Fan-out and continuation**: `for_each` steps expand into parallel `for_each_iteration` child jobs and fan back in via `runContinuation()` and `finalizerSweep()`.
- **Human-in-the-loop approval**: `approval` steps park runs cleanly with zero held processes and resume or fail on operator `Approve` / `Reject`.
- **Workflow cancellation & failed-run terminalization**: Explicit cancellation and run-level failure atomically cascade `'cancelled'` onto active sibling steps (`trg_cascade_cancel`) while preserving the failing step's error, guarding against late child inserts (`trg_guard_step_execution_insert`), and verifying active status before handler invocation.
- **Idempotent side effects**: Side-effect boundary keys (`side_effects`) prevent duplicate external effects across crash-and-retry re-executions.
- **Event history and live SSE updates**: Trigger-emitted append-only `step_execution_events` streamed to the UI via Server-Sent Events (`GET /api/runs/:id/stream`) with full-snapshot delivery.
- **Agent traces and tool execution**: Simulated durable AI agent steps (`agent` / `agent_run`) record `agent_traces` and `agent_tool_ledger` entries and rehydrate mid-thought after worker crashes.
- **Operational web dashboard**: React + TypeScript UI featuring an operational health strip, collapsible sidebar, interactive SVG-connected execution DAG, step/attempt inspector drawer, grouped chronological event timeline, agent flight recorder, and side-effect/plan viewers.

---

## Architecture Overview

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
| Backend / Engine | Node.js (>= 20), TypeScript, `tsx`, native `node:http` |
| Database | PostgreSQL 16 (`pg` client pool, SQL triggers & PL/pgSQL functions) |
| Testing | Node.js built-in test runner (`node:test`, `node:assert/strict`) |
| CI | GitHub Actions (`ubuntu-latest`, PostgreSQL 16 service container) |

---

## Screenshots

Screenshots can be placed under `docs/screenshots/` (for example: `dashboard.png`, `execution-dag.png`, `step-inspector.png`) and linked here once captured for release documentation.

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

*(To reset the database schema from scratch during local development, run `npm run db:reset` followed by `npm run db:migrate`.)*

### 4. Start the services

Run each component in its own terminal:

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

## Reliability & Benchmark Results

All measurements below are **local controlled test and benchmark measurements** (not production deployment metrics):

- **Automated test suite**: **66/66 tests passed** (`0` failed, `0` skipped) covering API security, ownership isolation, chokepoint invariants, worker authorization, failed-run terminalization, SSE snapshots, event chronology, retries, fan-out, and SIGKILL chaos recovery.
- **Distributed chaos benchmark** (`benchmarks/chaos/run.ts`, `benchmarks/chaos/results/chaos-40x3.json`):
  - **120/120 workflows completed** across 3 consecutive 40-workflow trials (`40/40` per trial).
  - **12 worker process SIGKILL terminations** injected mid-execution.
  - **42 task recoveries** completed across surviving/replacement workers.
  - **360/360 expected side effects** recorded exactly once (no missing or duplicate effects).
- **Local throughput benchmark** (`benchmarks/run.ts`, `benchmarks/BENCHMARKS.md`):
  - **170.80 workflows/sec** median throughput for Latchline vs **79.10 workflows/sec** for the original foundation under the corrected local comparison (`+115.93%` throughput improvement; 1,000 workflows per trial, batch size 8, pool size 5).

---

## Documentation

- [Architecture Guide](docs/ARCHITECTURE.md)
- [Configuration Reference](docs/CONFIGURATION.md)
- [Operations Runbook](docs/OPERATIONS.md)
- [Deployment Guide (Vercel, Render, Neon)](docs/DEPLOYMENT.md)
- [Deployment Readiness Checklist](docs/DEPLOYMENT_CHECKLIST.md)
- [Design System](DESIGN.md)

---

## Project Status

Latchline is an actively developed engineering project. Local integration, chaos, and frontend verification are complete; hosted cloud deployment (Vercel, Render, Neon) is documented for upcoming staging verification and is not yet live.

---

## License and Attribution

Licensed under the [MIT License](LICENSE) (`Copyright (c) 2026 Larry Galan`).

Latchline builds on the original [durable-workflow-engine](https://github.com/ltg220/durable-workflow-engine) foundation.
