import { z } from "zod";
import type { Contract } from "./contract.ts";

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

export const TokenUsage = z.strictObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  reasoning: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsage>;

export const ZERO_TOKENS: TokenUsage = Object.freeze({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
});

export const PendingQuestion = z.strictObject({
  source: z.enum(["form", "marker", "plan"]),
  formId: z.string().optional(),
  fieldKey: z.string().optional(),
  question: z.string(),
  options: z.array(z.string()).optional(),
  context: z.string().optional(),
  askedAt: z.number(),
});
export type PendingQuestion = z.infer<typeof PendingQuestion>;

export interface Task {
  id: string;
  parentId: string | null;
  title: string;
  brief: string;
  kind: TaskKind;
  tags: string[];
  contract: Contract;
  model: string;
  interactionMode: InteractionMode;
  baseBranch: string;
  dependsOn: string[];
  status: TaskStatus;
  statusReason: string | null;
  sessionId: string | null;
  worktreePath: string | null;
  branch: string | null;
  pendingQuestion: PendingQuestion | null;
  handoffPath: string | null;
  result: Record<string, unknown> | null;
  costUsd: number;
  /** True when some of costUsd was priced by fanout because OpenCode reported none. */
  costEstimated: boolean;
  tokens: TokenUsage;
  createdAt: number;
  updatedAt: number;
}

export const AttemptOutcome = z.enum([
  "running",
  "passed",
  "failed_verification",
  "failed",
  "cancelled",
  "interrupted",
  /** The worker ended its turn with a question or, in plan_first, a plan. */
  "asked",
]);
export type AttemptOutcome = z.infer<typeof AttemptOutcome>;

export interface Attempt {
  id: number;
  taskId: string;
  n: number;
  model: string;
  sessionId: string | null;
  outcome: AttemptOutcome;
  costUsd: number;
  /** True when some of costUsd was priced by fanout because OpenCode reported none. */
  costEstimated: boolean;
  tokens: TokenUsage;
  verification: Record<string, unknown> | null;
  startedAt: number;
  endedAt: number | null;
}

const TERMINAL: ReadonlySet<TaskStatus> = new Set(["merged", "rejected", "failed", "cancelled"]);

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL.has(status);
}
