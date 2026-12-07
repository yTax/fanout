import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AnswerInput,
  ATTENTION_STATUSES,
  type Config,
  DispatchInput,
  isTerminal,
  type PendingQuestion,
  ReviewInput,
  resolveContract,
  type Task,
  type TaskResultView,
  type TaskStatus,
  type TaskView,
  type TokenUsage,
  type UsageReport,
  type VerificationResult,
  WaitInput,
  ZERO_TOKENS,
} from "@fanout/shared";
import type { z } from "zod";
import { formatUsd, priceTokens, sumTokens } from "./cost.ts";
import type { FanoutEvent } from "./events.ts";
import { branchExists, currentBranch } from "./git.ts";
import {
  alreadyIntegrated,
  commitWorktree,
  defaultCommitMessage,
  IntegrationError,
  integrate,
} from "./merge.ts";
import { parseModelRef, type WorkerBackend, type WorkerEvent } from "./opencode/types.ts";
import { PriceBook } from "./pricing.ts";
import {
  type AttemptFailure,
  parseQuestionMarker,
  renderAnswer,
  renderEscalation,
  renderPlanApproved,
  renderPlanBrief,
  renderPlanRevision,
  renderRetry,
  renderRevision,
  renderWorkerBrief,
} from "./prompts/index.ts";
import { workerPermissions } from "./sandbox.ts";
import { runShell } from "./shell.ts";
import type { Store } from "./store.ts";
import { usageReport } from "./usage.ts";
import { verify } from "./verifier.ts";
import type { WorktreeManager } from "./worktrees.ts";

export class EngineError extends Error {
  override name = "EngineError";
  constructor(
    message: string,
    readonly code: "invalid" | "not_found" | "conflict" | "budget",
  ) {
    super(message);
  }
}

export interface EngineOptions {
  store: Store;
  backend: WorkerBackend;
  worktrees: WorktreeManager;
  config: Config;
  repoRoot: string;
  /** The project's .fanout directory. */
  stateDir: string;
  commandTimeoutMs?: number;
}

/** Statuses that hold a worker slot. */
const SLOT_STATUSES: readonly TaskStatus[] = [
  "preparing",
  "running",
  "needs_input",
  "verifying",
  "retrying",
  "escalating",
  "revising",
];
const DEAD_DEPENDENCY: readonly TaskStatus[] = ["failed", "rejected", "cancelled"];
const DIFF_PREVIEW_LINES = 400;
const TEXT_EVENT_LIMIT = 4000;
const ESCALATION_DIFF_LINES = 300;
// OpenCode's built-in agents: plan cannot edit files, build can.
const PLAN_AGENT = "plan";
const BUILD_AGENT = "build";

interface CurrentAttempt {
  attemptId: number;
  n: number;
  costAtStart: number;
  tokensAtStart: TokenUsage;
}

const noop = () => {};

function subtractTokens(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: Math.max(0, a.input - b.input),
    output: Math.max(0, a.output - b.output),
    reasoning: Math.max(0, a.reasoning - b.reasoning),
    cacheRead: Math.max(0, a.cacheRead - b.cacheRead),
    cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite),
  };
}

function hasTokens(t: TokenUsage): boolean {
  return t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite > 0;
}

function parse<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const r = schema.safeParse(raw);
  if (!r.success) {
    throw new EngineError(
      r.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "),
      "invalid",
    );
  }
  return r.data;
}

export function toTaskView(task: Task, attempts: number): TaskView {
  return {
    id: task.id,
    title: task.title,
    kind: task.kind,
    status: task.status,
    statusReason: task.statusReason,
    model: task.model,
    mode: task.interactionMode,
    baseBranch: task.baseBranch,
    branch: task.branch,
    worktreePath: task.worktreePath,
    dependsOn: task.dependsOn,
    pendingQuestion: task.pendingQuestion,
    attempts,
    costUsd: task.costUsd,
    costEstimated: task.costEstimated,
    tokens: task.tokens,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

/**
 * Drives tasks through their lifecycle: worktree, worker session, verification, review and
 * merge. All changes to one task run one at a time through a per-task queue.
 */
export class TaskEngine {
  private readonly store: Store;
  private readonly backend: WorkerBackend;
  private readonly worktrees: WorktreeManager;
  private readonly config: Config;
  private readonly repoRoot: string;
  private readonly stateDir: string;
  private readonly commandTimeoutMs: number;
  private readonly prices: PriceBook;
  /** Spending since this time counts against budget.sessionMaxUsd. */
  private readonly startedAt = Date.now();
  private readonly deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  /** When a task started waiting for an answer to a question its worker is blocked on. */
  private readonly pausedAt = new Map<string, number>();
  /** Time spent blocked on questions, which does not count toward maxDurationMin. */
  private readonly pausedMs = new Map<string, number>();

  private readonly sessions = new Map<string, string>();
  private readonly current = new Map<string, CurrentAttempt>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly starting = new Set<string>();
  private readonly cancelling = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private connectionLost = false;
  private stopped = false;
  /** Worker events that arrive while start() recovers; handled once recovery is done. */
  private held: WorkerEvent[] | null = [];

  constructor(opts: EngineOptions) {
    this.store = opts.store;
    this.backend = opts.backend;
    this.worktrees = opts.worktrees;
    this.config = opts.config;
    this.repoRoot = opts.repoRoot;
    this.stateDir = opts.stateDir;
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 10 * 60_000;
    this.prices = new PriceBook(opts.backend, opts.config);
  }

  async start(): Promise<void> {
    void this.prices.load();
    for (const t of this.store.listTasks()) {
      if (t.sessionId && !isTerminal(t.status)) this.sessions.set(t.sessionId, t.id);
    }
    // Subscribed before recovery so nothing is missed, but held back: a session that ends now
    // must not be handled before recovery has restored its attempt.
    this.unsubscribe = this.backend.subscribe((e) => {
      if (this.held) this.held.push(e);
      else this.onWorkerEvent(e);
    });
    await this.recover();
    const held = this.held ?? [];
    this.held = null;
    for (const e of held) this.onWorkerEvent(e);
    this.schedule();
  }

  /**
   * Picks up after a previous daemon stopped. Work that was between steps cannot be continued
   * where it stood, so it becomes interrupted; running workers are followed again.
   */
  private async recover(): Promise<void> {
    const stranded = ["preparing", "verifying", "retrying", "escalating", "revising"] as const;
    const live = ["running", "needs_input"] as const;
    for (const task of this.store.listTasks({ status: [...stranded, "approved", ...live] })) {
      const open = this.store.listAttempts(task.id).find((a) => a.outcome === "running");
      if (task.status === "approved") {
        const landed =
          task.branch !== null &&
          (await alreadyIntegrated(this.repoRoot, task.baseBranch, task.branch).catch(() => false));
        if (landed) {
          const leftover = await this.cleanup(task, { deleteBranch: true });
          const reason = `merged into ${task.baseBranch} before the daemon stopped`;
          this.store.transition(task.id, "merged", {
            reason: leftover ? `${reason}; ${leftover}` : reason,
            patch: { worktreePath: leftover ? task.worktreePath : null },
          });
        } else {
          this.store.transition(task.id, "awaiting_review", {
            reason: "the daemon stopped during the merge; check the base branch and approve again",
          });
        }
      } else if (task.status === "needs_input" && !open) {
        // Waiting on a question the worker asked in its reply: nothing runs.
      } else if (task.status !== "running" && task.status !== "needs_input") {
        if (open) this.store.finishAttempt(open.id, "interrupted");
        this.store.transition(task.id, "interrupted", {
          reason: `the daemon stopped while the task was ${task.status}`,
        });
      } else if (open && task.sessionId && task.worktreePath) {
        const info = await this.backend
          .getSession(task.sessionId, task.worktreePath)
          .catch(() => null);
        this.current.set(task.id, {
          attemptId: open.id,
          n: open.n,
          costAtStart: Math.max(0, (info?.costUsd ?? 0) - open.costUsd),
          tokensAtStart: subtractTokens(info?.tokens ?? ZERO_TOKENS, open.tokens),
        });
        if (task.status === "needs_input") this.pausedAt.set(task.id, Date.now());
      }
    }
    await this.reconcileRunning({ afterRestart: true });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    for (const timer of this.deadlines.values()) clearTimeout(timer);
    this.deadlines.clear();
    await this.idle();
  }

  /** Resolves once no task operation is in flight. */
  async idle(): Promise<void> {
    while (this.locks.size) await Promise.all([...this.locks.values()]);
  }

  private withTask<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn);
    const settled = run.then(noop, noop);
    this.locks.set(id, settled);
    void settled.then(() => {
      if (this.locks.get(id) === settled) this.locks.delete(id);
    });
    return run;
  }

  private artifacts(id: string, ...parts: string[]): string {
    return join(this.stateDir, "artifacts", id, ...parts);
  }

  private attemptCount(id: string): number {
    return this.store.listAttempts(id).length;
  }

  view(id: string): TaskView {
    return toTaskView(this.requireTask(id), this.attemptCount(id));
  }

  private requireTask(id: string): Task {
    const t = this.store.getTask(id);
    if (!t) throw new EngineError(`no task with id ${id}`, "not_found");
    return t;
  }

  usage(): UsageReport {
    return usageReport({
      attempts: this.store.attemptsSince(0),
      task: (id) => this.store.getTask(id),
      sessionStartedAt: this.startedAt,
      budgetUsd: this.config.budget.sessionMaxUsd,
      orchestratorPricing: this.config.orchestratorPricing,
    });
  }

  list(opts: { active?: boolean } = {}): TaskView[] {
    const tasks = this.store.listTasks();
    return tasks
      .filter((t) => !opts.active || !isTerminal(t.status))
      .map((t) => toTaskView(t, this.attemptCount(t.id)));
  }

  /** Spending since the daemon started, which budget.sessionMaxUsd limits. */
  sessionSpend(): number {
    return this.store.spendSince(this.startedAt);
  }

  async dispatch(raw: unknown): Promise<TaskView> {
    const input = parse(DispatchInput, raw);
    const spent = this.sessionSpend();
    const budget = this.config.budget.sessionMaxUsd;
    if (spent >= budget) {
      throw new EngineError(
        `session budget reached: ${formatUsd(spent)} spent since the daemon started, budget.sessionMaxUsd is ${formatUsd(budget)}`,
        "budget",
      );
    }
    const model = input.model ?? this.config.workers.default;
    if (!this.config.workers.models[model]) {
      const known = Object.keys(this.config.workers.models).join(", ");
      throw new EngineError(`unknown worker '${model}' (configured: ${known})`, "invalid");
    }
    for (const dep of input.dependsOn) {
      if (!this.store.getTask(dep)) throw new EngineError(`dependsOn: no task ${dep}`, "invalid");
    }
    const baseBranch = input.baseBranch ?? (await currentBranch(this.repoRoot));
    if (!baseBranch) {
      throw new EngineError("HEAD is detached; pass baseBranch explicitly", "invalid");
    }
    if (!(await branchExists(this.repoRoot, baseBranch))) {
      throw new EngineError(`base branch '${baseBranch}' does not exist`, "invalid");
    }
    const task = this.store.createTask({
      title: input.title,
      brief: input.brief,
      kind: input.kind,
      tags: input.tags,
      contract: resolveContract(this.config.contract, input.contract),
      model,
      interactionMode: input.mode ?? this.config.interaction.mode,
      baseBranch,
      dependsOn: input.dependsOn,
    });
    this.schedule();
    return toTaskView(task, 0);
  }

  private schedule(): void {
    if (this.stopped) return;
    const tasks = this.store.listTasks({ status: [...SLOT_STATUSES, "queued"] });
    const active = new Set([
      ...tasks.filter((t) => SLOT_STATUSES.includes(t.status)).map((t) => t.id),
      ...this.starting,
    ]);
    for (const t of tasks) {
      if (t.status !== "queued" || this.starting.has(t.id)) continue;
      const deps = t.dependsOn.map((id) => this.store.getTask(id));
      const dead = deps.find((d) => !d || DEAD_DEPENDENCY.includes(d.status));
      if (dead !== undefined) {
        const reason = dead
          ? `dependency ${dead.id} is ${dead.status}`
          : "a dependency was deleted";
        void this.withTask(t.id, async () => this.fail(t.id, reason));
        continue;
      }
      if (!deps.every((d) => d?.status === "merged")) continue;
      if (active.size >= this.config.workers.maxConcurrent) break;
      active.add(t.id);
      this.starting.add(t.id);
      void this.withTask(t.id, () => this.prepare(t.id)).finally(() => {
        this.starting.delete(t.id);
      });
    }
  }

  private async prepare(id: string): Promise<void> {
    const task = this.requireTask(id);
    if (task.status !== "queued") return;
    this.store.transition(id, "preparing");
    try {
      const wt = await this.worktrees.create(id, task.baseBranch);
      this.store.updateTask(id, { worktreePath: wt.path, branch: wt.branch });
      for (const [i, command] of this.config.worktrees.setup.entries()) {
        const r = await runShell({
          command,
          cwd: wt.path,
          timeoutMs: this.commandTimeoutMs,
          logPath: this.artifacts(id, "setup", `${i + 1}.log`),
        });
        this.store.addEvent(id, "setup.command", {
          command,
          exitCode: r.exitCode,
          timedOut: r.timedOut,
          durationMs: r.durationMs,
        });
        if (r.exitCode !== 0 || r.timedOut) {
          this.fail(id, `setup command failed: ${command}\n${r.tail}`);
          return;
        }
      }
      const prepared = this.requireTask(id);
      await this.launch(id, this.firstPrompt(prepared, wt.path), {
        agent: this.planning(prepared) ? PLAN_AGENT : undefined,
      });
    } catch (err) {
      this.fail(id, `could not start the worker: ${(err as Error).message}`);
    }
  }

  /** True while a plan_first task has no approved plan yet. */
  private planning(task: Task): boolean {
    return (
      task.interactionMode === "plan_first" &&
      !this.store.events({ taskId: task.id }).some((e) => e.type === "plan.approved")
    );
  }

  /** The first prompt of a task; an escalation repeats it for the next model. */
  private firstPrompt(task: Task, directory: string): string {
    const opts = { nativeQuestions: this.backend.capabilities.questions };
    return this.planning(task)
      ? renderPlanBrief(task, directory, opts)
      : renderWorkerBrief(task, directory, opts);
  }

  private async launch(id: string, prompt: string, opts: { agent?: string } = {}): Promise<void> {
    const task = this.requireTask(id);
    const directory = task.worktreePath;
    if (!directory) throw new Error(`task ${id} has no worktree`);
    const worker = this.config.workers.models[task.model];
    if (!worker) throw new Error(`worker '${task.model}' is no longer configured`);

    await this.prices.load();
    let sessionId = task.sessionId;
    if (!sessionId) {
      const session = await this.backend.createSession({
        directory,
        model: parseModelRef(worker.model, worker.variant),
        title: `fanout ${id}: ${task.title}`,
        permissions: workerPermissions({
          sandbox: this.config.sandbox,
          forbiddenPaths: task.contract.forbiddenPaths,
          interactionMode: task.interactionMode,
        }),
        metadata: { fanoutTask: id },
        ...(opts.agent ? { agent: opts.agent } : {}),
      });
      sessionId = session.id;
    } else if (opts.agent) {
      await this.backend.switchAgent(sessionId, directory, opts.agent);
    }
    this.sessions.set(sessionId, id);
    const info = await this.backend.getSession(sessionId, directory);
    const attempt = this.store.startAttempt(id, task.model, sessionId);
    this.current.set(id, {
      attemptId: attempt.id,
      n: attempt.n,
      costAtStart: info?.costUsd ?? 0,
      tokensAtStart: info?.tokens ?? ZERO_TOKENS,
    });
    this.store.transition(id, "running", { patch: { sessionId, pendingQuestion: null } });
    this.armDeadline(id, attempt.id);
    await this.backend.prompt(sessionId, directory, prompt);
  }

  /** Stops the task's worker once the attempts together pass contract.maxDurationMin. */
  private armDeadline(id: string, attemptId: number): void {
    clearTimeout(this.deadlines.get(id));
    const task = this.requireTask(id);
    const limitMs = task.contract.maxDurationMin * 60_000;
    const now = Date.now();
    const usedMs =
      this.store.listAttempts(id).reduce((sum, a) => sum + ((a.endedAt ?? now) - a.startedAt), 0) -
      (this.pausedMs.get(id) ?? 0);
    const timer = setTimeout(
      () => {
        this.deadlines.delete(id);
        void this.withTask(id, async () => {
          const t = this.store.getTask(id);
          if (t?.status !== "running" || this.current.get(id)?.attemptId !== attemptId) return;
          await this.abort(
            id,
            `time limit reached: the attempts took more than contract.maxDurationMin (${task.contract.maxDurationMin} min)`,
          );
        });
      },
      Math.max(0, limitMs - usedMs),
    );
    timer.unref?.();
    this.deadlines.set(id, timer);
  }

  /** Stops a running worker and fails the task. */
  private async abort(id: string, reason: string): Promise<void> {
    const task = this.requireTask(id);
    if (isTerminal(task.status)) return;
    if (task.sessionId && task.worktreePath && ["running", "needs_input"].includes(task.status)) {
      await this.backend.interrupt(task.sessionId, task.worktreePath).catch(noop);
    }
    this.fail(id, reason);
  }

  private fail(id: string, reason: string): void {
    const task = this.store.getTask(id);
    if (!task || isTerminal(task.status)) return;
    const cur = this.current.get(id);
    if (cur) {
      const attempt = this.store.listAttempts(id).find((a) => a.id === cur.attemptId);
      if (attempt?.outcome === "running") this.store.finishAttempt(cur.attemptId, "failed");
      this.current.delete(id);
    }
    this.store.transition(id, "failed", { reason });
    this.schedule();
  }

  private onWorkerEvent(e: WorkerEvent): void {
    if (e.type === "connection") {
      if (e.state === "down") this.connectionLost = true;
      else if (this.connectionLost) {
        this.connectionLost = false;
        void this.reconcileRunning();
      }
      return;
    }
    const id = this.sessions.get(e.sessionId);
    if (!id) return;
    switch (e.type) {
      case "usage":
        this.recordUsage(id, e.costUsd, e.tokens);
        break;
      case "tool":
        if (e.phase === "started") this.store.addEvent(id, "worker.tool", { name: e.name });
        break;
      case "text":
        this.store.addEvent(id, "worker.text", { text: e.text.slice(0, TEXT_EVENT_LIMIT) });
        break;
      case "question":
        void this.withTask(id, () => this.onQuestion(id, e.question));
        break;
      case "question.closed":
        void this.withTask(id, async () => {
          const t = this.requireTask(id);
          const q = t.pendingQuestion;
          if (t.status === "needs_input" && q?.source === "form" && q.formId === e.formId) {
            this.resume(id, "the question was answered in OpenCode");
          }
        });
        break;
      case "permission":
        void this.withTask(id, () => this.onPermission(id, e));
        break;
      case "execution.ended":
        void this.withTask(id, () => this.onExecutionEnded(id, e));
        break;
    }
  }

  private recordUsage(id: string, sessionCost: number, sessionTokens: TokenUsage): void {
    const cur = this.current.get(id);
    if (!cur) return;
    const tokens = subtractTokens(sessionTokens, cur.tokensAtStart);
    let costUsd = Math.max(0, sessionCost - cur.costAtStart);
    let costEstimated = false;
    // Subscription plans report no cost; price the tokens so budgets and reports still work.
    if (costUsd === 0 && hasTokens(tokens)) {
      const attempt = this.store.listAttempts(id).find((a) => a.id === cur.attemptId);
      const pricing = attempt ? this.prices.for(attempt.model) : null;
      if (pricing) {
        costUsd = priceTokens(tokens, pricing);
        costEstimated = true;
      }
    }
    this.store.updateAttempt(cur.attemptId, { costUsd, costEstimated, tokens });
    const attempts = this.store.listAttempts(id);
    const task = this.store.updateTask(id, {
      costUsd: attempts.reduce((sum, a) => sum + a.costUsd, 0),
      costEstimated: attempts.some((a) => a.costEstimated),
      tokens: sumTokens(attempts.map((a) => a.tokens)),
    });
    const limit = task.contract.maxCostUsd;
    if (task.costUsd > limit && (task.status === "running" || task.status === "needs_input")) {
      void this.withTask(id, () =>
        this.abort(
          id,
          `cost limit reached: ${formatUsd(task.costUsd)}${task.costEstimated ? " (estimated)" : ""} spent, contract.maxCostUsd is ${formatUsd(limit)}`,
        ),
      );
    }
  }

  private async onQuestion(
    id: string,
    question: Extract<WorkerEvent, { type: "question" }>["question"],
  ): Promise<void> {
    const task = this.requireTask(id);
    if (!task.worktreePath) return;
    if (task.interactionMode !== "review_at_end" && task.status === "running") {
      const { fields } = question;
      const describe = (f: (typeof fields)[number]) =>
        f.description && f.description !== f.title ? `${f.title}\n${f.description}` : f.title;
      const text =
        fields.length === 1
          ? describe(fields[0]!)
          : fields.map((f, i) => `${i + 1}. ${describe(f)}`).join("\n");
      const options = fields.length === 1 ? fields[0]!.options : [];
      this.store.addEvent(id, "worker.question", { source: "form", question: text });
      this.clearDeadline(id);
      this.pausedAt.set(id, Date.now());
      this.store.transition(id, "needs_input", {
        reason: "the worker asked a question",
        patch: {
          pendingQuestion: {
            source: "form",
            formId: question.formId,
            question: text,
            ...(options.length ? { options } : {}),
            askedAt: Date.now(),
          },
        },
      });
      return;
    }
    // Without an interactive mode the question tool is denied; this covers a worker that asks
    // anyway, so it is never left waiting.
    const answer = Object.fromEntries(
      question.fields.map((f) => [
        f.key,
        "No answer is available. Choose the most reasonable option and state the assumption in your summary.",
      ]),
    );
    this.store.addEvent(id, "worker.question", { fields: question.fields, autoAnswered: true });
    await this.backend.answerQuestion(
      question.sessionId,
      task.worktreePath,
      question.formId,
      answer,
    );
  }

  private async onPermission(
    id: string,
    e: Extract<WorkerEvent, { type: "permission" }>,
  ): Promise<void> {
    const task = this.requireTask(id);
    if (!task.worktreePath) return;
    this.store.addEvent(id, "worker.permission_denied", {
      action: e.action,
      resources: e.resources,
    });
    await this.backend.rejectPermission(
      e.sessionId,
      task.worktreePath,
      e.requestId,
      `fanout workers may not ${e.action} ${e.resources.join(" ")}. Continue without it and mention it in your summary.`,
    );
  }

  private async onExecutionEnded(
    id: string,
    e: Extract<WorkerEvent, { type: "execution.ended" }>,
  ): Promise<void> {
    let task = this.requireTask(id);
    // The session stopped while blocked on a question form (aborted in OpenCode, for example).
    if (task.status === "needs_input" && task.pendingQuestion?.source === "form") {
      this.resume(id, "the worker stopped waiting for an answer");
      task = this.requireTask(id);
    }
    if (task.status !== "running") return;
    if (e.outcome === "succeeded") {
      if (task.interactionMode !== "review_at_end" && (await this.askedInReply(task))) return;
      return this.verifyAttempt(id);
    }
    if (e.outcome === "interrupted") {
      if (this.cancelling.has(id)) return;
      const cur = this.current.get(id);
      if (cur) this.store.finishAttempt(cur.attemptId, "interrupted");
      this.current.delete(id);
      this.store.transition(id, "interrupted", {
        reason: `worker interrupted (${e.reason ?? "unknown"})`,
      });
      this.schedule();
      return;
    }
    const cur = this.current.get(id);
    if (cur) this.store.finishAttempt(cur.attemptId, "failed");
    this.current.delete(id);
    await this.afterFailure(id, { kind: "worker", error: e.error ?? "unknown error" });
  }

  /**
   * Looks for a question, or a plan in plan_first, at the end of the worker's turn, and hands
   * it to the orchestrator. Returns true when the task now waits for an answer or was failed.
   */
  private async askedInReply(task: Task): Promise<boolean> {
    const reply =
      task.sessionId && task.worktreePath
        ? await this.backend.lastAssistantText(task.sessionId, task.worktreePath).catch(() => null)
        : null;
    const marker = reply ? parseQuestionMarker(reply) : null;
    if (marker) {
      this.waitForAnswer(task.id, "the worker asked a question", { source: "marker", ...marker });
      return true;
    }
    if (!this.planning(task)) return false;
    const cur = this.current.get(task.id);
    if (!reply?.trim()) {
      if (cur) this.store.finishAttempt(cur.attemptId, "failed");
      this.current.delete(task.id);
      await this.afterFailure(task.id, { kind: "worker", error: "the reply contained no plan" });
      return true;
    }
    this.store.addEvent(task.id, "plan.proposed", { plan: reply });
    this.waitForAnswer(task.id, "the worker proposed a plan", {
      source: "plan",
      question: "Approve this plan, or send it back with changes.",
      context: reply,
    });
    return true;
  }

  private waitForAnswer(
    id: string,
    reason: string,
    question: Omit<PendingQuestion, "askedAt">,
  ): void {
    const cur = this.current.get(id);
    if (cur) this.store.finishAttempt(cur.attemptId, "asked");
    this.current.delete(id);
    this.clearDeadline(id);
    if (question.source !== "plan") {
      this.store.addEvent(id, "worker.question", {
        source: question.source,
        question: question.question,
      });
    }
    this.store.transition(id, "needs_input", {
      reason,
      patch: { pendingQuestion: { ...question, askedAt: Date.now() } },
    });
  }

  /** The worker is running again after waiting on a question form. */
  private resume(id: string, reason: string): void {
    const since = this.pausedAt.get(id);
    if (since !== undefined) {
      this.pausedMs.set(id, (this.pausedMs.get(id) ?? 0) + Date.now() - since);
      this.pausedAt.delete(id);
    }
    this.store.transition(id, "running", { reason, patch: { pendingQuestion: null } });
    const cur = this.current.get(id);
    if (cur) this.armDeadline(id, cur.attemptId);
  }

  private clearDeadline(id: string): void {
    clearTimeout(this.deadlines.get(id));
    this.deadlines.delete(id);
  }

  answer(id: string, raw: unknown): Promise<TaskView> {
    const input = parse(AnswerInput, raw);
    return this.withTask(id, async () => {
      const task = this.requireTask(id);
      const question = task.pendingQuestion;
      if (task.status !== "needs_input" || !question) {
        throw new EngineError(
          `task ${id} is ${task.status}, not waiting for an answer`,
          "conflict",
        );
      }
      const text = input.answer?.trim() ?? "";

      if (question.source === "plan") {
        if (input.approve) {
          this.store.addEvent(id, "plan.approved", { edits: text || null });
          await this.relaunch(id, renderPlanApproved(text), { agent: BUILD_AGENT });
        } else {
          if (!text) throw new EngineError("answer is required to send a plan back", "invalid");
          this.store.addEvent(id, "plan.revise", { feedback: text });
          await this.relaunch(id, renderPlanRevision(text));
        }
        return this.view(id);
      }

      if (!text) throw new EngineError("answer is required", "invalid");
      this.store.addEvent(id, "question.answered", { answer: text });
      if (question.source === "form" && task.sessionId && task.worktreePath) {
        const forms = await this.backend
          .pendingQuestions(task.sessionId, task.worktreePath)
          .catch(() => []);
        const form = forms.find((f) => f.formId === question.formId);
        if (form) {
          const answer = Object.fromEntries(form.fields.map((f) => [f.key, text]));
          await this.backend.answerQuestion(task.sessionId, task.worktreePath, form.formId, answer);
          this.resume(id, "question answered");
          return this.view(id);
        }
        // The form is gone, for example because OpenCode restarted; the answer goes in a new
        // prompt to the same session.
        for (const a of this.store.listAttempts(id)) {
          if (a.outcome === "running") this.store.finishAttempt(a.id, "interrupted");
        }
        this.current.delete(id);
        this.pausedAt.delete(id);
      }
      await this.relaunch(id, renderAnswer(text));
      return this.view(id);
    });
  }

  private async relaunch(id: string, prompt: string, opts?: { agent?: string }): Promise<void> {
    try {
      await this.launch(id, prompt, opts);
    } catch (err) {
      this.fail(id, `could not resume the worker: ${(err as Error).message}`);
    }
  }

  /**
   * After a failed attempt: retry with the same model while it has retries left, then move to
   * the next model on the escalation ladder, then give up.
   */
  private async afterFailure(id: string, failure: AttemptFailure): Promise<void> {
    const task = this.requireTask(id);
    const { maxRetriesPerModel, ladder } = this.config.escalation;
    const attempts = this.store.listAttempts(id);
    const failedOnModel = attempts.filter(
      (a) =>
        a.model === task.model && (a.outcome === "failed" || a.outcome === "failed_verification"),
    ).length;
    const summary =
      failure.kind === "verification"
        ? `verification ${failure.result.summary}`
        : `worker failed: ${failure.error}`;

    if (failedOnModel <= maxRetriesPerModel) {
      this.store.transition(id, "retrying", {
        reason: `${summary}; retry ${failedOnModel} of ${maxRetriesPerModel} on ${task.model}`,
      });
      try {
        await this.launch(id, renderRetry(failure));
      } catch (err) {
        this.fail(id, `could not retry: ${(err as Error).message}`);
      }
      return;
    }

    // A model chosen outside the ladder was picked on purpose, so it is not replaced.
    const position = ladder.indexOf(task.model);
    const next = position >= 0 ? ladder[position + 1] : undefined;
    if (next && task.worktreePath) {
      const diff = await this.worktrees
        .diff(task.worktreePath, task.baseBranch)
        .then((d) => d.split("\n").slice(0, ESCALATION_DIFF_LINES).join("\n"))
        .catch(() => "");
      this.store.transition(id, "escalating", {
        reason: `${summary}; moving from ${task.model} to ${next}`,
        patch: { model: next, sessionId: null },
      });
      try {
        const escalated = this.requireTask(id);
        await this.launch(
          id,
          renderEscalation(this.firstPrompt(escalated, task.worktreePath), failure, diff),
          { agent: this.planning(escalated) ? PLAN_AGENT : undefined },
        );
      } catch (err) {
        this.fail(id, `could not start ${next}: ${(err as Error).message}`);
      }
      return;
    }

    const tried = [...new Set(attempts.map((a) => a.model))].join(", ");
    this.fail(id, `${summary}; no retries left (tried ${tried})`);
  }

  private async verifyAttempt(id: string): Promise<void> {
    this.store.transition(id, "verifying");
    const task = this.requireTask(id);
    const cur = this.current.get(id);
    const path = task.worktreePath!;
    try {
      await commitWorktree(path, `fanout checkpoint: ${id} attempt ${cur?.n ?? 0}`);
    } catch (err) {
      this.fail(id, `could not commit the worker's changes: ${(err as Error).message}`);
      return;
    }
    let result: VerificationResult;
    try {
      result = await verify({
        worktrees: this.worktrees,
        worktreePath: path,
        baseRef: task.baseBranch,
        contract: task.contract,
        logDir: this.artifacts(id, `attempt-${cur?.n ?? 0}`),
        commandTimeoutMs: this.commandTimeoutMs,
      });
    } finally {
      // Build output and caches produced by the checks must not end up in the task branch.
      await this.worktrees.discardUncommitted(path).catch(noop);
    }
    const workerSummary = task.sessionId
      ? await this.backend.lastAssistantText(task.sessionId, path).catch(() => null)
      : null;

    if (cur) {
      this.store.finishAttempt(cur.attemptId, result.passed ? "passed" : "failed_verification", {
        verification: result as unknown as Record<string, unknown>,
      });
      this.current.delete(id);
    }
    this.store.updateTask(id, { result: { verification: result, workerSummary } });
    this.store.addEvent(id, "verification", { passed: result.passed, summary: result.summary });

    if (result.passed) {
      await this.writeDiff(id).catch(noop);
      this.store.transition(id, "awaiting_review", { reason: result.summary });
      this.schedule();
    } else {
      await this.afterFailure(id, { kind: "verification", result });
    }
  }

  private async writeDiff(id: string): Promise<string | null> {
    const task = this.requireTask(id);
    let diff: string;
    if (task.worktreePath && existsSync(task.worktreePath)) {
      diff = await this.worktrees.diff(task.worktreePath, task.baseBranch);
    } else if (task.branch && (await branchExists(this.repoRoot, task.branch))) {
      diff = await this.worktrees.branchDiff(task.branch, task.baseBranch);
    } else {
      return null;
    }
    const path = this.artifacts(id, "diff.patch");
    mkdirSync(this.artifacts(id), { recursive: true });
    writeFileSync(path, diff);
    return path;
  }

  review(id: string, raw: unknown): Promise<TaskView> {
    const input = parse(ReviewInput, raw);
    return this.withTask(id, async () => {
      const task = this.requireTask(id);
      if (task.status !== "awaiting_review") {
        throw new EngineError(`task ${id} is ${task.status}, not awaiting_review`, "conflict");
      }
      if (input.action === "approve") {
        const strategy = input.strategy ?? this.config.worktrees.onApprove;
        // Once merged the base contains the changes, so the reviewable diff is saved first.
        await this.writeDiff(id).catch(noop);
        this.store.transition(id, "approved");
        let merge: Awaited<ReturnType<typeof integrate>>;
        try {
          merge = await integrate({
            repoRoot: this.repoRoot,
            baseBranch: task.baseBranch,
            taskBranch: task.branch!,
            strategy,
            message: input.commitMessage ?? defaultCommitMessage(task.kind, task.title),
          });
        } catch (err) {
          const message = (err as Error).message;
          this.store.transition(id, "awaiting_review", { reason: `merge failed: ${message}` });
          throw new EngineError(message, err instanceof IntegrationError ? "conflict" : "invalid");
        }
        // The merge has landed, so the task is merged even if cleanup fails.
        const leftover = await this.cleanup(task, { deleteBranch: strategy !== "keep-branch" });
        const landed =
          strategy === "keep-branch"
            ? `kept on branch ${task.branch}`
            : `${strategy} into ${task.baseBranch} as ${merge.commit?.slice(0, 12)}`;
        this.store.transition(id, "merged", {
          reason: leftover ? `${landed}; ${leftover}` : landed,
          patch: {
            worktreePath: leftover ? task.worktreePath : null,
            result: { ...task.result, merge },
          },
        });
        this.schedule();
      } else if (input.action === "revise") {
        this.store.transition(id, "revising", { reason: "changes requested" });
        this.store.addEvent(id, "review.revise", { feedback: input.feedback });
        try {
          await this.launch(id, renderRevision(input.feedback));
        } catch (err) {
          this.fail(id, `could not resume the worker: ${(err as Error).message}`);
        }
      } else {
        this.store.transition(id, "rejected", { reason: input.reason ?? "rejected in review" });
        const leftover = await this.cleanup(task, { deleteBranch: true });
        if (!leftover) this.store.updateTask(id, { worktreePath: null });
        this.schedule();
      }
      return this.view(id);
    });
  }

  /**
   * Removes a task's worktree (and branch). Returns null when done, or a note for the task
   * when the folder could not be removed; that never undoes the step that led here.
   */
  private async cleanup(task: Task, opts: { deleteBranch: boolean }): Promise<string | null> {
    if (task.worktreePath) await this.backend.releaseDirectory(task.worktreePath);
    try {
      await this.worktrees.remove(task.id, opts);
      return null;
    } catch (err) {
      const error = (err as Error).message;
      this.store.addEvent(task.id, "worktree.cleanup_failed", { path: task.worktreePath, error });
      return `the worktree at ${task.worktreePath} could not be removed and can be deleted by hand`;
    }
  }

  cancel(id: string, reason = "cancelled"): Promise<TaskView> {
    return this.withTask(id, async () => {
      const task = this.requireTask(id);
      if (isTerminal(task.status) || task.status === "approved") {
        throw new EngineError(`task ${id} is already ${task.status}`, "conflict");
      }
      if (task.sessionId && task.worktreePath && ["running", "needs_input"].includes(task.status)) {
        this.cancelling.add(id);
        await this.backend.interrupt(task.sessionId, task.worktreePath).catch(noop);
      }
      const cur = this.current.get(id);
      if (cur) this.store.finishAttempt(cur.attemptId, "cancelled");
      this.current.delete(id);
      this.store.transition(id, "cancelled", { reason });
      if (task.worktreePath) {
        // The branch is kept so the work can still be inspected or picked up by hand.
        const leftover = await this.cleanup(task, { deleteBranch: false });
        if (!leftover) this.store.updateTask(id, { worktreePath: null });
      }
      this.cancelling.delete(id);
      this.schedule();
      return this.view(id);
    });
  }

  /**
   * Resolves with the given tasks that need attention (or are finished), waiting up to the
   * timeout for one to get there. Returns an empty list on timeout.
   */
  async wait(raw: unknown): Promise<TaskView[]> {
    const input = parse(WaitInput, raw);
    for (const id of input.ids) this.requireTask(id);
    const ready = () =>
      input.ids
        .map((id) => this.store.getTask(id)!)
        .filter((t) => ATTENTION_STATUSES.includes(t.status))
        .map((t) => toTaskView(t, this.attemptCount(t.id)));
    const now = ready();
    if (now.length || input.timeoutMs === 0) return now;

    return new Promise((resolve) => {
      const ids = new Set(input.ids);
      const finish = () => {
        clearTimeout(timer);
        off();
        resolve(ready());
      };
      const off = this.store.bus.subscribe((e: FanoutEvent) => {
        if (e.type !== "task.status" || !e.taskId || !ids.has(e.taskId)) return;
        if (ATTENTION_STATUSES.includes(e.payload.to as TaskStatus)) finish();
      });
      const timer = setTimeout(finish, input.timeoutMs);
    });
  }

  async result(id: string): Promise<TaskResultView> {
    const task = this.requireTask(id);
    const attempts = this.store.listAttempts(id);
    const stored = (task.result ?? {}) as {
      verification?: VerificationResult;
      workerSummary?: string | null;
      merge?: TaskResultView["merge"];
    };
    let diffPath: string | null = this.artifacts(id, "diff.patch");
    if (!isTerminal(task.status) && task.status !== "queued") {
      diffPath = await this.writeDiff(id).catch(() => diffPath);
    }
    let diff: string | null = null;
    let diffTruncated = false;
    if (diffPath && existsSync(diffPath)) {
      const lines = readFileSync(diffPath, "utf8").split("\n");
      diffTruncated = lines.length > DIFF_PREVIEW_LINES;
      diff = lines.slice(0, DIFF_PREVIEW_LINES).join("\n");
    } else {
      diffPath = null;
    }
    return {
      task: toTaskView(task, attempts.length),
      workerSummary: stored.workerSummary ?? null,
      verification: stored.verification ?? null,
      files: stored.verification?.files ?? [],
      diffPath,
      diff,
      diffTruncated,
      attempts,
      merge: stored.merge ?? null,
    };
  }

  /** After the event stream was down, catch up on sessions that finished in the meantime. */
  private async reconcileRunning(opts: { afterRestart?: boolean } = {}): Promise<void> {
    for (const task of this.store.listTasks({ status: ["running"] })) {
      if (!task.sessionId || !task.worktreePath) continue;
      const info = await this.backend
        .getSession(task.sessionId, task.worktreePath)
        .catch(() => null);
      // After a restart, an idle session with no recorded outcome was cut off with its server.
      const lost = !info || (opts.afterRestart && !info.busy && !info.outcome);
      if (lost) {
        void this.withTask(task.id, async () => {
          if (this.requireTask(task.id).status !== "running") return;
          const cur = this.current.get(task.id);
          if (cur) this.store.finishAttempt(cur.attemptId, "interrupted");
          this.current.delete(task.id);
          this.store.transition(task.id, "interrupted", {
            reason: info
              ? "the worker stopped with the previous daemon"
              : "worker session disappeared",
          });
          this.schedule();
        });
      } else if (!info.busy && info.outcome) {
        const outcome = info.outcome;
        void this.withTask(task.id, () =>
          this.onExecutionEnded(task.id, {
            type: "execution.ended",
            sessionId: task.sessionId!,
            outcome,
          }),
        );
      }
    }
  }
}
