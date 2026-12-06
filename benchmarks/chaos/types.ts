export interface FailureEvent {
  killNumber: number;
  workerName: string;
  pid: number | undefined;
  mechanism: "SIGKILL" | "TerminateProcess";
  strandedRowsVerified: number;
  effectsRecordedAtKill: number;
  timestamp: string;
}

export interface InvariantCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface StaleWorkerFencingResult {
  passed: boolean;
  staleWorkerId: string;
  replacementWorkerId: string;
  heartbeatRejected: boolean;
  staleCompletionRejected: boolean;
  finalOwnerCleared: boolean;
  finalStatus: string;
  sideEffectCount: number;
}

export interface ChaosTrialResult {
  trial: number;
  status: "passed" | "failed";
  workflowsTotal: number;
  workflowsRecovered: number;
  workerCount: number;
  workerCrashes: number;
  reclaimedTasks: number;
  staleCompletionsRejected: number;
  totalRetries: number;
  dedupedCollisions: number;
  recoveryDurationMs: number;
  expectedSideEffects: number;
  actualSideEffects: number;
  missingSideEffects: number;
  duplicateSideEffects: number;
  invariantsPassed: boolean;
  invariants: InvariantCheck[];
  staleWorkerFencing: StaleWorkerFencingResult;
  failureTimeline: FailureEvent[];
}

export interface ChaosBenchmarkReport {
  suite: "latchline-chaos-40";
  timestamp: string;
  environment: {
    nodeVersion: string;
    postgresVersion: string;
    os: string;
    cpus: number;
    killMechanism: string;
  };
  config: {
    trials: number;
    workflowsPerTrial: number;
    fanOutPerWorkflow: number;
    workersPerTrial: number;
    killsPerTrial: number;
    leaseSeconds: number;
    heartbeatMs: number;
    sweepIntervalMs: number;
  };
  summary: {
    allTrialsPassed: boolean;
    totalWorkflows: number;
    totalRecovered: number;
    totalWorkerCrashes: number;
    totalReclaimedTasks: number;
    totalStaleRejections: number;
    totalMissingSideEffects: number;
    totalDuplicateSideEffects: number;
  };
  trials: ChaosTrialResult[];
}
