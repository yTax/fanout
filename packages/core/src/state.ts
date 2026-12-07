import type { TaskStatus } from "@fanout/shared";

const ABORTS = ["cancelled", "interrupted", "failed"] as const satisfies TaskStatus[];

export const TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  queued: ["preparing", "cancelled", "failed"],
  preparing: ["running", ...ABORTS],
  // A failed model call is retried or escalated like a failed check.
  running: ["needs_input", "verifying", "retrying", "escalating", ...ABORTS],
  needs_input: ["running", ...ABORTS],
  verifying: ["awaiting_review", "retrying", "escalating", ...ABORTS],
  retrying: ["running", ...ABORTS],
  escalating: ["running", ...ABORTS],
  awaiting_review: ["approved", "revising", "rejected", "cancelled"],
  revising: ["running", ...ABORTS],
  // A failed merge (conflict, dirty base checkout) sends the task back for review.
  approved: ["merged", "awaiting_review"],
  // Resuming creates a fresh session in the existing worktree.
  interrupted: ["running", "cancelled", "failed"],
  merged: [],
  rejected: [],
  failed: [],
  cancelled: [],
};

export class TransitionError extends Error {
  override name = "TransitionError";
  constructor(
    readonly from: TaskStatus,
    readonly to: TaskStatus,
  ) {
    super(`invalid task transition ${from} -> ${to}`);
  }
}

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) throw new TransitionError(from, to);
}

const ACTIVE: ReadonlySet<TaskStatus> = new Set([
  "preparing",
  "running",
  "verifying",
  "retrying",
  "escalating",
]);

export function isActive(status: TaskStatus): boolean {
  return ACTIVE.has(status);
}
