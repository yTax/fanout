import { z } from "zod";

export const TaskKind = z.enum([
  "feature",
  "bugfix",
  "refactor",
  "tests",
  "docs",
  "boilerplate",
  "migration",
  "perf",
  "concurrency",
  "other",
]);
export type TaskKind = z.infer<typeof TaskKind>;

export const TaskStatus = z.enum([
  "queued",
  "preparing",
  "running",
  "needs_input",
  "verifying",
  "retrying",
  "escalating",
  "awaiting_review",
  "revising",
  "approved",
  "merged",
  "rejected",
  "failed",
  "cancelled",
  "interrupted",
]);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const InteractionMode = z.enum(["review_at_end", "ask_when_unsure", "plan_first"]);
export type InteractionMode = z.infer<typeof InteractionMode>;

const TERMINAL: ReadonlySet<TaskStatus> = new Set(["merged", "rejected", "failed", "cancelled"]);

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL.has(status);
}
