import type { DaemonClient } from "@fanout/daemon";
import { DaemonRequestError } from "@fanout/daemon";
import { DispatchInput, type TaskResultView, type TaskView } from "@fanout/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export interface McpOptions {
  /** Returns a client for a running daemon, starting one if needed. */
  connect: () => Promise<DaemonClient>;
  version: string;
}

const INSTRUCTIONS = `fanout runs coding tasks on cheaper worker models, each in its own git worktree and branch.

Typical flow:
1. dispatch_task (or dispatch_tasks for independent work) with a self-contained brief: the goal, the files or modules involved, constraints and what done looks like. Workers do not see this conversation.
2. wait_tasks until a task needs attention.
3. task_result to read the worker's summary, the verification checks and the diff.
4. review_task: approve (merges into the base branch), revise (sends feedback to the same worker) or reject.

fanout runs the project's typecheck, lint and test commands itself; a task only reaches awaiting_review when they pass.`;

function text(value: unknown): CallToolResult {
  return {
    content: [
      { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) },
    ],
  };
}

function compact(t: TaskView) {
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    ...(t.statusReason ? { reason: t.statusReason } : {}),
    model: t.model,
    branch: t.branch,
    ...(t.dependsOn.length ? { dependsOn: t.dependsOn } : {}),
    ...(t.pendingQuestion ? { question: t.pendingQuestion } : {}),
    attempts: t.attempts,
    costUsd: Number(t.costUsd.toFixed(4)),
  };
}

export function formatResult(r: TaskResultView): string {
  const lines = [`Task ${r.task.id}: ${r.task.title}`, `Status: ${r.task.status}`];
  if (r.task.statusReason) lines.push(`Reason: ${r.task.statusReason}`);
  lines.push(
    `Branch: ${r.task.branch ?? "(none)"}  Attempts: ${r.task.attempts}  Cost: $${r.task.costUsd.toFixed(4)}`,
  );
  if (r.merge) lines.push(`Merged: ${r.merge.strategy} ${r.merge.commit ?? ""}`.trimEnd());
  if (r.verification) {
    lines.push("", `Verification: ${r.verification.summary}`);
    for (const c of r.verification.checks) {
      lines.push(`  ${c.passed ? "ok  " : "FAIL"} ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
      if (!c.passed && c.tail) lines.push(...c.tail.split("\n").map((l) => `       ${l}`));
      if (!c.passed && c.logPath) lines.push(`       (full output: ${c.logPath})`);
    }
  }
  if (r.files.length) {
    lines.push("", "Files:");
    for (const f of r.files) {
      const counts = f.additions === null ? "binary" : `+${f.additions} -${f.deletions}`;
      lines.push(`  ${f.status} ${f.oldPath ? `${f.oldPath} -> ` : ""}${f.path} (${counts})`);
    }
  }
  lines.push("", "Worker summary:", r.workerSummary?.trim() || "(none)");
  if (r.diff !== null) {
    lines.push("", r.diffTruncated ? `Diff (truncated; full diff at ${r.diffPath}):` : "Diff:");
    lines.push("```diff", r.diff.trimEnd(), "```");
  }
  return lines.join("\n");
}

async function guard(
  fn: () => Promise<CallToolResult>,
  onConnectionError: () => void,
): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (!(err instanceof DaemonRequestError)) onConnectionError();
    return {
      isError: true,
      content: [{ type: "text", text: `fanout: ${(err as Error).message}` }],
    };
  }
}

export function createMcpServer(opts: McpOptions): McpServer {
  let client: Promise<DaemonClient> | null = null;
  const daemon = () => {
    client ??= opts.connect().catch((err) => {
      client = null;
      throw err;
    });
    return client;
  };
  // A failure that is not an HTTP error from the daemon usually means it went away; the next call
  // finds or starts a new one.
  const reset = () => {
    client = null;
  };
  const tool = (fn: (c: DaemonClient) => Promise<CallToolResult>) =>
    guard(async () => fn(await daemon()), reset);

  const server = new McpServer(
    { name: "fanout", version: opts.version },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "dispatch_task",
    {
      title: "Dispatch a task",
      description:
        "Start a coding task on a worker model in a new git worktree. Returns at once; use wait_tasks to follow it. The brief must stand on its own: the worker cannot see this conversation.",
      inputSchema: DispatchInput,
    },
    (input) => tool(async (c) => text(compact(await c.dispatch(input)))),
  );

  server.registerTool(
    "dispatch_tasks",
    {
      title: "Dispatch several tasks",
      description:
        "Start several tasks at once. Workers run in parallel up to the configured limit; use dependsOn (ids of tasks already dispatched) for work that must wait for another task to be merged.",
      inputSchema: z.object({ tasks: z.array(DispatchInput).min(1).max(20) }),
    },
    ({ tasks }) => tool(async (c) => text((await c.dispatchMany(tasks)).map(compact))),
  );

  server.registerTool(
    "task_status",
    {
      title: "Task status",
      description: "Status of one task, or of all tasks when no id is given.",
      inputSchema: z.object({
        id: z.string().optional(),
        activeOnly: z.boolean().default(false).describe("Only tasks that are not finished"),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ id, activeOnly }) =>
      tool(async (c) =>
        text(id ? compact(await c.get(id)) : (await c.list({ active: activeOnly })).map(compact)),
      ),
  );

  server.registerTool(
    "wait_tasks",
    {
      title: "Wait for tasks",
      description:
        "Block until at least one of the given tasks needs attention (awaiting_review, needs_input, failed, interrupted) or is finished, or until the timeout. Returns those tasks; an empty list means the timeout passed.",
      inputSchema: z.object({
        ids: z.array(z.string()).min(1),
        timeoutSeconds: z.int().min(0).max(600).default(240),
      }),
      annotations: { readOnlyHint: true },
    },
    ({ ids, timeoutSeconds }) =>
      tool(async (c) => {
        const ready = await c.wait({ ids, timeoutMs: timeoutSeconds * 1000 });
        return text(
          ready.length
            ? ready.map(compact)
            : `No task needed attention within ${timeoutSeconds}s. Still running: ${ids.join(", ")}`,
        );
      }),
  );

  server.registerTool(
    "task_result",
    {
      title: "Task result",
      description:
        "The worker's summary, the verification checks, the changed files and the diff of a task. Read this before review_task.",
      inputSchema: z.object({ id: z.string() }),
      annotations: { readOnlyHint: true },
    },
    ({ id }) => tool(async (c) => text(formatResult(await c.result(id)))),
  );

  server.registerTool(
    "review_task",
    {
      title: "Review a task",
      description:
        "Decide on a task in awaiting_review. approve merges the branch into the base branch (squash by default) and removes the worktree. revise sends feedback to the same worker, which then verifies again. reject discards the work.",
      inputSchema: z.object({
        id: z.string(),
        action: z.enum(["approve", "revise", "reject"]),
        feedback: z.string().optional().describe("Required for revise: what to change"),
        reason: z.string().optional().describe("For reject"),
        commitMessage: z
          .string()
          .optional()
          .describe(
            "For approve; defaults to a conventional commit from the task's kind and title",
          ),
        strategy: z.enum(["squash", "merge", "keep-branch"]).optional().describe("For approve"),
      }),
    },
    ({ id, action, feedback, reason, commitMessage, strategy }) =>
      tool(async (c) => {
        if (action === "revise" && !feedback?.trim()) {
          return { isError: true, content: [{ type: "text", text: "revise needs feedback" }] };
        }
        const input =
          action === "approve"
            ? { action, commitMessage, strategy }
            : action === "revise"
              ? { action, feedback: feedback! }
              : { action, reason };
        return text(compact(await c.review(id, input)));
      }),
  );

  server.registerTool(
    "cancel_task",
    {
      title: "Cancel a task",
      description:
        "Stop a task that is queued or running and remove its worktree. The branch is kept.",
      inputSchema: z.object({ id: z.string(), reason: z.string().optional() }),
      annotations: { destructiveHint: true },
    },
    ({ id, reason }) => tool(async (c) => text(compact(await c.cancel(id, reason)))),
  );

  return server;
}
