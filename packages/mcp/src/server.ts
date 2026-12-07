import { formatUsageReport, formatUsd } from "@fanout/core";
import type { DaemonClient } from "@fanout/daemon";
import { DaemonRequestError } from "@fanout/daemon";
import {
  DispatchInput,
  type PendingQuestion,
  type TaskResultView,
  type TaskView,
} from "@fanout/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export interface McpOptions {
  /**
   * Returns a client for the daemon of the git repo containing `project` (or the server's own
   * directory when it is undefined), starting the daemon if needed.
   */
  connect: (project: string | undefined) => Promise<DaemonClient>;
  version: string;
}

const INSTRUCTIONS = `fanout runs coding tasks on cheaper worker models, each in its own git worktree and branch.

Typical flow:
1. dispatch_task (or dispatch_tasks for independent work) with a self-contained brief: the goal, the files or modules involved, constraints and what done looks like. Workers do not see this conversation.
2. wait_tasks until a task needs attention.
3. task_result to read the worker's summary, the verification checks and the diff.
4. review_task: approve (merges into the base branch), revise (sends feedback to the same worker) or reject.

A task in needs_input waits for you: its worker asked a question (interaction mode ask_when_unsure), or proposed a plan (plan_first). Reply with answer_task.

fanout runs the project's typecheck, lint and test commands itself; a task only reaches awaiting_review when they pass.

Every tool takes an optional project: a path inside the git repo to work on. It defaults to the directory this server runs in. Tasks dispatched in this session are found by id without it.`;

const ProjectArg = z
  .string()
  .optional()
  .describe(
    "Path inside the git repo to work on. Defaults to the directory the fanout MCP server runs in.",
  );

function costLabel(t: Pick<TaskView, "costUsd" | "costEstimated">): string {
  return `${formatUsd(t.costUsd)}${t.costEstimated ? " (estimated)" : ""}`;
}

function text(value: unknown): CallToolResult {
  return {
    content: [
      { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) },
    ],
  };
}

function pendingView(q: PendingQuestion) {
  if (q.source === "plan") {
    return { plan: q.context ?? "", next: "answer_task: approve, or approve false with feedback" };
  }
  return {
    question: q.question,
    ...(q.options ? { options: q.options } : {}),
    ...(q.context ? { context: q.context } : {}),
    next: "answer_task with an answer",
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
    ...(t.pendingQuestion ? pendingView(t.pendingQuestion) : {}),
    attempts: t.attempts,
    cost: costLabel(t),
  };
}

export function formatResult(r: TaskResultView): string {
  const lines = [`Task ${r.task.id}: ${r.task.title}`, `Status: ${r.task.status}`];
  if (r.task.statusReason) lines.push(`Reason: ${r.task.statusReason}`);
  lines.push(
    `Branch: ${r.task.branch ?? "(none)"}  Attempts: ${r.task.attempts}  Cost: ${costLabel(r.task)}`,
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

/** The request never reached a daemon, so sending it again cannot do anything twice. */
function connectionRefused(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === "ConnectionRefused" || code === "ECONNREFUSED";
}

async function guard(
  fn: () => Promise<CallToolResult>,
  onConnectionError: () => void,
): Promise<CallToolResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof DaemonRequestError)) onConnectionError();
      // The daemon went away (stopped, restarted, crashed): find or start one and try once more.
      if (attempt === 0 && connectionRefused(err)) continue;
      return {
        isError: true,
        content: [{ type: "text", text: `fanout: ${(err as Error).message}` }],
      };
    }
  }
}

export function createMcpServer(opts: McpOptions): McpServer {
  const clients = new Map<string, Promise<DaemonClient>>();
  const taskProjects = new Map<string, string | undefined>();
  const keyOf = (project: string | undefined) => project ?? "";

  const daemon = (project: string | undefined) => {
    const key = keyOf(project);
    let client = clients.get(key);
    if (!client) {
      client = opts.connect(project).catch((err) => {
        clients.delete(key);
        throw err;
      });
      clients.set(key, client);
    }
    return client;
  };
  const tool = (project: string | undefined, fn: (c: DaemonClient) => Promise<CallToolResult>) =>
    // A failure that is not an HTTP error from the daemon usually means it went away; forgetting
    // the client makes the next try find or start a new one.
    guard(
      async () => fn(await daemon(project)),
      () => clients.delete(keyOf(project)),
    );
  /** The project a task id belongs to, if this session dispatched it. */
  const projectFor = (id: string, project: string | undefined) => project ?? taskProjects.get(id);
  const remember = (tasks: TaskView[], project: string | undefined) => {
    for (const t of tasks) taskProjects.set(t.id, project);
    return tasks;
  };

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
      inputSchema: DispatchInput.extend({ project: ProjectArg }),
    },
    ({ project, ...input }) =>
      tool(project, async (c) => text(compact(remember([await c.dispatch(input)], project)[0]!))),
  );

  server.registerTool(
    "dispatch_tasks",
    {
      title: "Dispatch several tasks",
      description:
        "Start several tasks at once. Workers run in parallel up to the configured limit; use dependsOn (ids of tasks already dispatched) for work that must wait for another task to be merged.",
      inputSchema: z.object({ tasks: z.array(DispatchInput).min(1).max(20), project: ProjectArg }),
    },
    ({ tasks, project }) =>
      tool(project, async (c) => text(remember(await c.dispatchMany(tasks), project).map(compact))),
  );

  server.registerTool(
    "task_status",
    {
      title: "Task status",
      description: "Status of one task, or of all tasks of the project when no id is given.",
      inputSchema: z.object({
        id: z.string().optional(),
        activeOnly: z.boolean().default(false).describe("Only tasks that are not finished"),
        project: ProjectArg,
      }),
      annotations: { readOnlyHint: true },
    },
    ({ id, activeOnly, project }) =>
      id
        ? tool(projectFor(id, project), async (c) => text(compact(await c.get(id))))
        : tool(project, async (c) => text((await c.list({ active: activeOnly })).map(compact))),
  );

  server.registerTool(
    "usage_report",
    {
      title: "Usage report",
      description:
        "What the worker models cost: this session (since the daemon started) against its budget, the project total, per model and per task. Includes an estimate of what the orchestrator alone would have cost when orchestratorPricing is configured.",
      inputSchema: z.object({ project: ProjectArg }),
      annotations: { readOnlyHint: true },
    },
    ({ project }) =>
      tool(project, async (c) => ({
        content: [{ type: "text", text: formatUsageReport(await c.usage()) }],
      })),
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
        project: ProjectArg,
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ ids, timeoutSeconds, project }) => {
      const groups = new Map<string, { project: string | undefined; ids: string[] }>();
      for (const id of ids) {
        const p = projectFor(id, project);
        const g = groups.get(keyOf(p)) ?? { project: p, ids: [] };
        g.ids.push(id);
        groups.set(keyOf(p), g);
      }
      const timedOut = `No task needed attention within ${timeoutSeconds}s. Still running: ${ids.join(", ")}`;
      if (groups.size === 1) {
        const [g] = groups.values();
        return tool(g!.project, async (c) => {
          const ready = await c.wait({ ids: g!.ids, timeoutMs: timeoutSeconds * 1000 });
          return text(ready.length ? ready.map(compact) : timedOut);
        });
      }
      // Tasks in several projects: wait on each daemon and answer with the first that has news.
      return new Promise<CallToolResult>((resolve) => {
        let left = groups.size;
        for (const g of groups.values()) {
          void tool(g.project, async (c) => {
            const ready = await c.wait({ ids: g.ids, timeoutMs: timeoutSeconds * 1000 });
            return ready.length ? text(ready.map(compact)) : text(timedOut);
          }).then((r) => {
            left--;
            const empty = !r.isError && (r.content[0] as { text: string }).text === timedOut;
            if (!empty || left === 0) resolve(r);
          });
        }
      });
    },
  );

  server.registerTool(
    "task_result",
    {
      title: "Task result",
      description:
        "The worker's summary, the verification checks, the changed files and the diff of a task. Read this before review_task.",
      inputSchema: z.object({ id: z.string(), project: ProjectArg }),
      annotations: { readOnlyHint: true },
    },
    ({ id, project }) =>
      tool(projectFor(id, project), async (c) => text(formatResult(await c.result(id)))),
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
        project: ProjectArg,
      }),
    },
    ({ id, action, feedback, reason, commitMessage, strategy, project }) =>
      tool(projectFor(id, project), async (c) => {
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
    "answer_task",
    {
      title: "Answer a task",
      description:
        "Reply to a task in needs_input. For a question from the worker, answer it; the same worker session continues with the answer. For a plan_first plan, approve it to start building (answer may hold changes to the plan), or set approve to false and give feedback in answer to get a revised plan.",
      inputSchema: z.object({
        id: z.string(),
        answer: z
          .string()
          .optional()
          .describe(
            "Required for a question, and for a plan sent back. Optional changes when approving a plan",
          ),
        approve: z
          .boolean()
          .default(true)
          .describe("Plans only: false sends the plan back with answer as feedback"),
        project: ProjectArg,
      }),
    },
    ({ id, answer, approve, project }) =>
      tool(projectFor(id, project), async (c) =>
        text(compact(await c.answer(id, { approve, ...(answer === undefined ? {} : { answer }) }))),
      ),
  );

  server.registerTool(
    "cancel_task",
    {
      title: "Cancel a task",
      description:
        "Stop a task that is queued or running and remove its worktree. The branch is kept.",
      inputSchema: z.object({ id: z.string(), reason: z.string().optional(), project: ProjectArg }),
      annotations: { destructiveHint: true },
    },
    ({ id, reason, project }) =>
      tool(projectFor(id, project), async (c) => text(compact(await c.cancel(id, reason)))),
  );

  return server;
}
