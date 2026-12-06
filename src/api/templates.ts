import type { WorkflowPlan } from "../types.js";

export interface WorkflowPreset {
  id: string;
  name: string;
  description: string;
  plan: WorkflowPlan;
}

export const WORKFLOW_PRESETS: WorkflowPreset[] = [
  {
    id: "fanout-pipeline",
    name: "Fan-Out Pipeline",
    description: "Generates 8 items, processes them in parallel across workers with idempotency keys, and summarizes.",
    plan: {
      steps: [
        { id: "prepare", type: "task", task: "make_items", input: { count: 8 } },
        {
          id: "crunch",
          type: "for_each",
          depends_on: ["prepare"],
          items: "{{steps.prepare.output.items}}",
          item_task: "process_item",
        },
        {
          id: "summarize",
          type: "task",
          task: "summarize",
          depends_on: ["crunch"],
          input: { results: "{{steps.crunch.output}}" },
        },
      ],
    },
  },
  {
    id: "flaky-retry",
    name: "Flaky Worker Retry",
    description: "Demonstrates automatic same-row queue retry with exponential backoff on transient failures.",
    plan: {
      steps: [
        { id: "prepare", type: "task", task: "make_items", input: { count: 4 } },
        {
          id: "crunch",
          type: "for_each",
          depends_on: ["prepare"],
          items: "{{steps.prepare.output.items}}",
          item_task: "flaky_item",
        },
        {
          id: "summarize",
          type: "task",
          task: "summarize",
          depends_on: ["crunch"],
          input: { results: "{{steps.crunch.output}}" },
        },
      ],
    },
  },
  {
    id: "approval-gate",
    name: "Human Approval Gate",
    description: "Runs a draft step, parks durably at awaiting_approval with zero processes waiting, then publishes on approval.",
    plan: {
      steps: [
        { id: "draft", type: "task", task: "make_items", input: { count: 1 } },
        { id: "gate", type: "approval", depends_on: ["draft"] },
        { id: "publish", type: "task", task: "finish", depends_on: ["gate"] },
      ],
    },
  },
  {
    id: "fragile-run-retry",
    name: "Fragile Step (Run-Level Retry)",
    description: "Fails on attempt 1 so you can trigger a run-level retry from the UI and inspect append-only attempt history.",
    plan: {
      steps: [
        { id: "fragile", type: "task", task: "fragile_step" },
        { id: "after", type: "task", task: "finish", depends_on: ["fragile"] },
      ],
    },
  },
  {
    id: "durable-agent",
    name: "Durable AI Agent",
    description: "Executes a multi-iteration agent step on the worker queue with flight-recorder traces and rehydration.",
    plan: {
      steps: [
        {
          id: "research",
          type: "agent",
          goal: "Analyze vendor MSA termination & liability clauses",
          script: [
            { tool: "list_documents", arg: "workspace", thinking_ms: 450 },
            { tool: "search_documents", arg: "termination clause", thinking_ms: 450 },
            { tool: "read_document", arg: "msa.pdf#section-3", thinking_ms: 450 },
            { tool: "read_document", arg: "msa.pdf#liability", thinking_ms: 450 },
            { tool: "evaluate_math", arg: "cap = 2 * annual_fee", thinking_ms: 450 },
          ],
        },
        {
          id: "file_report",
          type: "task",
          task: "finish",
          depends_on: ["research"],
          input: { answer: "{{steps.research.output.answer}}" },
        },
      ],
    },
  },
];
