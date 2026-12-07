import { z } from "zod";
import { ContractOverride } from "./contract.ts";
import {
  type Attempt,
  InteractionMode,
  type PendingQuestion,
  TaskKind,
  type TaskStatus,
  type TokenUsage,
} from "./task.ts";
import type { ChangedFile, VerificationResult } from "./verification.ts";

export const DispatchInput = z.strictObject({
  title: z.string().trim().min(1).max(200),
  brief: z.string().trim().min(1),
  kind: TaskKind.default("feature"),
  tags: z.array(z.string()).default([]),
  contract: ContractOverride.optional(),
  model: z
    .string()
    .optional()
    .describe("Worker name from workers.models; defaults to workers.default"),
  mode: InteractionMode.optional(),
  baseBranch: z.string().optional().describe("Defaults to the branch checked out in the repo"),
  dependsOn: z.array(z.string()).default([]),
});
export type DispatchInput = z.input<typeof DispatchInput>;

export const ReviewInput = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("approve"),
    commitMessage: z.string().trim().min(1).optional(),
    strategy: z.enum(["squash", "merge", "keep-branch"]).optional(),
  }),
  z.strictObject({ action: z.literal("revise"), feedback: z.string().trim().min(1) }),
  z.strictObject({ action: z.literal("reject"), reason: z.string().optional() }),
]);
export type ReviewInput = z.input<typeof ReviewInput>;

export const AnswerInput = z.strictObject({
  answer: z
    .string()
    .optional()
    .describe(
      "The answer to the question. For a plan: changes to make before building it, or the feedback when approve is false",
    ),
  approve: z
    .boolean()
    .default(true)
    .describe("Plans only: false sends the plan back with the answer as feedback"),
});
export type AnswerInput = z.input<typeof AnswerInput>;

export const WaitInput = z.strictObject({
  ids: z.array(z.string()).min(1),
  timeoutMs: z.int().min(0).max(600_000).default(240_000),
});
export type WaitInput = z.input<typeof WaitInput>;

/** Statuses where a task needs the orchestrator, or is finished. */
export const ATTENTION_STATUSES: readonly TaskStatus[] = [
  "awaiting_review",
  "needs_input",
  "failed",
  "merged",
  "rejected",
  "cancelled",
  "interrupted",
];

export interface TaskView {
  id: string;
  title: string;
  kind: TaskKind;
  status: TaskStatus;
  statusReason: string | null;
  model: string;
  mode: InteractionMode;
  baseBranch: string;
  branch: string | null;
  worktreePath: string | null;
  dependsOn: string[];
  pendingQuestion: PendingQuestion | null;
  attempts: number;
  costUsd: number;
  /** True when part of costUsd was priced by fanout because OpenCode reported no cost. */
  costEstimated: boolean;
  tokens: TokenUsage;
  createdAt: number;
  updatedAt: number;
}

export interface UsageTotals {
  costUsd: number;
  /** True when part of costUsd was priced by fanout from the model catalog. */
  costEstimated: boolean;
  tokens: TokenUsage;
  attempts: number;
  tasks: number;
  /**
   * The same tokens priced at orchestratorPricing: a rough estimate of what the orchestrator
   * would have spent doing the work itself. Null when orchestratorPricing is not configured.
   */
  orchestratorEstimateUsd: number | null;
}

export interface TaskUsage {
  id: string;
  title: string;
  status: TaskStatus;
  model: string;
  attempts: number;
  costUsd: number;
  costEstimated: boolean;
}

export interface UsageReport {
  /** Since this daemon started. */
  session: UsageTotals & { since: number; budgetUsd: number; remainingUsd: number };
  /** Everything recorded for this project. */
  project: UsageTotals;
  /** Project totals per worker model. */
  byModel: Array<UsageTotals & { model: string }>;
  /** Tasks with attempts in this session, most expensive first. */
  byTask: TaskUsage[];
}

export interface TaskResultView {
  task: TaskView;
  workerSummary: string | null;
  verification: VerificationResult | null;
  files: ChangedFile[];
  diffPath: string | null;
  /** The diff, cut to a readable length. The full diff is at diffPath. */
  diff: string | null;
  diffTruncated: boolean;
  attempts: Attempt[];
  merge: { commit: string | null; strategy: string; updatedCheckout: string | null } | null;
}
