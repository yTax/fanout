import { Database } from "bun:sqlite";
import {
  type Attempt,
  type AttemptOutcome,
  type Contract,
  type InteractionMode,
  type PendingQuestion,
  type Task,
  type TaskKind,
  type TaskStatus,
  type TokenUsage,
  ZERO_TOKENS,
} from "@fanout/shared";
import { EventBus, type FanoutEvent } from "./events.ts";
import { newTaskId } from "./ids.ts";
import { assertTransition } from "./state.ts";

const MIGRATIONS: string[] = [
  `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    parent_id TEXT,
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    kind TEXT NOT NULL,
    tags TEXT NOT NULL,
    contract TEXT NOT NULL,
    model TEXT NOT NULL,
    interaction_mode TEXT NOT NULL,
    base_branch TEXT NOT NULL,
    depends_on TEXT NOT NULL,
    status TEXT NOT NULL,
    status_reason TEXT,
    session_id TEXT,
    worktree_path TEXT,
    branch TEXT,
    pending_question TEXT,
    handoff_path TEXT,
    result TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    tokens TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX tasks_status ON tasks(status);

  CREATE TABLE attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    n INTEGER NOT NULL,
    model TEXT NOT NULL,
    session_id TEXT,
    outcome TEXT NOT NULL,
    cost_usd REAL NOT NULL DEFAULT 0,
    tokens TEXT NOT NULL,
    verification TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    UNIQUE (task_id, n)
  );

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    ts INTEGER NOT NULL
  );
  CREATE INDEX events_task ON events(task_id, seq);
  `,
  `
  ALTER TABLE tasks ADD COLUMN cost_estimated INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE attempts ADD COLUMN cost_estimated INTEGER NOT NULL DEFAULT 0;
  `,
];

export interface NewTask {
  title: string;
  brief: string;
  kind: TaskKind;
  tags?: string[];
  contract: Contract;
  model: string;
  interactionMode: InteractionMode;
  baseBranch: string;
  dependsOn?: string[];
  parentId?: string | null;
}

export type TaskPatch = Partial<
  Pick<
    Task,
    | "model"
    | "sessionId"
    | "worktreePath"
    | "branch"
    | "pendingQuestion"
    | "handoffPath"
    | "result"
    | "costUsd"
    | "costEstimated"
    | "tokens"
    | "baseBranch"
  >
>;

const PATCH_COLUMNS: Record<keyof TaskPatch, { column: string; json: boolean }> = {
  model: { column: "model", json: false },
  sessionId: { column: "session_id", json: false },
  worktreePath: { column: "worktree_path", json: false },
  branch: { column: "branch", json: false },
  pendingQuestion: { column: "pending_question", json: true },
  handoffPath: { column: "handoff_path", json: false },
  result: { column: "result", json: true },
  costUsd: { column: "cost_usd", json: false },
  costEstimated: { column: "cost_estimated", json: false },
  tokens: { column: "tokens", json: true },
  baseBranch: { column: "base_branch", json: false },
};

interface TaskRow {
  id: string;
  parent_id: string | null;
  title: string;
  brief: string;
  kind: string;
  tags: string;
  contract: string;
  model: string;
  interaction_mode: string;
  base_branch: string;
  depends_on: string;
  status: string;
  status_reason: string | null;
  session_id: string | null;
  worktree_path: string | null;
  branch: string | null;
  pending_question: string | null;
  handoff_path: string | null;
  result: string | null;
  cost_usd: number;
  cost_estimated: number;
  tokens: string;
  created_at: number;
  updated_at: number;
}

interface AttemptRow {
  id: number;
  task_id: string;
  n: number;
  model: string;
  session_id: string | null;
  outcome: string;
  cost_usd: number;
  cost_estimated: number;
  tokens: string;
  verification: string | null;
  started_at: number;
  ended_at: number | null;
}

interface EventRow {
  seq: number;
  task_id: string | null;
  type: string;
  payload: string;
  ts: number;
}

function parseJson<T>(text: string | null): T | null {
  return text === null ? null : (JSON.parse(text) as T);
}

function toTask(r: TaskRow): Task {
  return {
    id: r.id,
    parentId: r.parent_id,
    title: r.title,
    brief: r.brief,
    kind: r.kind as TaskKind,
    tags: JSON.parse(r.tags),
    contract: JSON.parse(r.contract),
    model: r.model,
    interactionMode: r.interaction_mode as InteractionMode,
    baseBranch: r.base_branch,
    dependsOn: JSON.parse(r.depends_on),
    status: r.status as TaskStatus,
    statusReason: r.status_reason,
    sessionId: r.session_id,
    worktreePath: r.worktree_path,
    branch: r.branch,
    pendingQuestion: parseJson<PendingQuestion>(r.pending_question),
    handoffPath: r.handoff_path,
    result: parseJson<Record<string, unknown>>(r.result),
    costUsd: r.cost_usd,
    costEstimated: r.cost_estimated === 1,
    tokens: JSON.parse(r.tokens),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toAttempt(r: AttemptRow): Attempt {
  return {
    id: r.id,
    taskId: r.task_id,
    n: r.n,
    model: r.model,
    sessionId: r.session_id,
    outcome: r.outcome as AttemptOutcome,
    costUsd: r.cost_usd,
    costEstimated: r.cost_estimated === 1,
    tokens: JSON.parse(r.tokens),
    verification: parseJson<Record<string, unknown>>(r.verification),
    startedAt: r.started_at,
    endedAt: r.ended_at,
  };
}

function toEvent(r: EventRow): FanoutEvent {
  return { seq: r.seq, taskId: r.task_id, type: r.type, payload: JSON.parse(r.payload), ts: r.ts };
}

export class NotFoundError extends Error {
  override name = "NotFoundError";
}

export interface StoreOptions {
  bus?: EventBus;
  now?: () => number;
}

export class Store {
  readonly bus: EventBus;
  private readonly now: () => number;
  private pending: FanoutEvent[] = [];
  private depth = 0;

  private constructor(
    private readonly db: Database,
    opts: StoreOptions,
  ) {
    this.bus = opts.bus ?? new EventBus();
    this.now = opts.now ?? Date.now;
  }

  static open(path: string, opts: StoreOptions = {}): Store {
    const db = new Database(path, { create: true, strict: true });
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    migrate(db);
    return new Store(db, opts);
  }

  close(): void {
    this.db.close();
  }

  get schemaVersion(): number {
    return (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  }

  /** Runs fn in a transaction; events recorded inside are published only after commit. */
  tx<T>(fn: () => T): T {
    const mark = this.pending.length;
    this.depth++;
    let result: T;
    try {
      result = this.db.transaction(fn)();
    } catch (err) {
      this.depth--;
      this.pending.length = mark;
      throw err;
    }
    this.depth--;
    if (this.depth === 0) {
      const events = this.pending;
      this.pending = [];
      for (const e of events) this.bus.publish(e);
    }
    return result;
  }

  addEvent(taskId: string | null, type: string, payload: Record<string, unknown> = {}) {
    return this.tx(() => {
      const ts = this.now();
      const row = this.db
        .query("INSERT INTO events (task_id, type, payload, ts) VALUES (?, ?, ?, ?) RETURNING seq")
        .get(taskId, type, JSON.stringify(payload), ts) as { seq: number };
      const event: FanoutEvent = { seq: row.seq, taskId, type, payload, ts };
      this.pending.push(event);
      return event;
    });
  }

  events(opts: { afterSeq?: number; taskId?: string; limit?: number } = {}): FanoutEvent[] {
    const limit = opts.limit ?? 1000;
    const rows = opts.taskId
      ? this.db
          .query("SELECT * FROM events WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?")
          .all(opts.taskId, opts.afterSeq ?? 0, limit)
      : this.db
          .query("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?")
          .all(opts.afterSeq ?? 0, limit);
    return (rows as EventRow[]).map(toEvent);
  }

  createTask(input: NewTask, id: string = newTaskId(this.now())): Task {
    return this.tx(() => {
      const ts = this.now();
      this.db
        .query(
          `INSERT INTO tasks (id, parent_id, title, brief, kind, tags, contract, model,
             interaction_mode, base_branch, depends_on, status, tokens, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
        )
        .run(
          id,
          input.parentId ?? null,
          input.title,
          input.brief,
          input.kind,
          JSON.stringify(input.tags ?? []),
          JSON.stringify(input.contract),
          input.model,
          input.interactionMode,
          input.baseBranch,
          JSON.stringify(input.dependsOn ?? []),
          JSON.stringify(ZERO_TOKENS),
          ts,
          ts,
        );
      this.addEvent(id, "task.created", {
        title: input.title,
        kind: input.kind,
        model: input.model,
      });
      return this.requireTask(id);
    });
  }

  getTask(id: string): Task | null {
    const row = this.db.query("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | null;
    return row ? toTask(row) : null;
  }

  requireTask(id: string): Task {
    const task = this.getTask(id);
    if (!task) throw new NotFoundError(`no task with id ${id}`);
    return task;
  }

  listTasks(filter: { status?: readonly TaskStatus[]; parentId?: string } = {}): Task[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.status?.length) {
      where.push(`status IN (${filter.status.map(() => "?").join(", ")})`);
      params.push(...filter.status);
    }
    if (filter.parentId) {
      where.push("parent_id = ?");
      params.push(filter.parentId);
    }
    const sql = `SELECT * FROM tasks${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id`;
    return (this.db.query(sql).all(...params) as TaskRow[]).map(toTask);
  }

  updateTask(id: string, patch: TaskPatch): Task {
    return this.tx(() => {
      this.applyPatch(id, patch);
      return this.requireTask(id);
    });
  }

  transition(id: string, to: TaskStatus, opts: { reason?: string; patch?: TaskPatch } = {}): Task {
    return this.tx(() => {
      const from = this.requireTask(id).status;
      assertTransition(from, to);
      this.db
        .query("UPDATE tasks SET status = ?, status_reason = ?, updated_at = ? WHERE id = ?")
        .run(to, opts.reason ?? null, this.now(), id);
      if (opts.patch) this.applyPatch(id, opts.patch);
      this.addEvent(id, "task.status", { from, to, reason: opts.reason ?? null });
      return this.requireTask(id);
    });
  }

  private applyPatch(id: string, patch: TaskPatch): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, value] of Object.entries(patch) as [keyof TaskPatch, unknown][]) {
      if (value === undefined) continue;
      const spec = PATCH_COLUMNS[key];
      if (!spec) throw new Error(`not a patchable task field: ${key}`);
      sets.push(`${spec.column} = ?`);
      values.push(
        spec.json && value !== null
          ? JSON.stringify(value)
          : typeof value === "boolean"
            ? Number(value)
            : (value as string | number | null),
      );
    }
    if (!sets.length) return;
    sets.push("updated_at = ?");
    values.push(this.now(), id);
    const res = this.db.query(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).run(...values);
    if (res.changes === 0) throw new NotFoundError(`no task with id ${id}`);
  }

  /** Total cost of attempts started at or after `since` (ms since epoch). */
  spendSince(since: number): number {
    const r = this.db
      .query("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM attempts WHERE started_at >= ?")
      .get(since) as { total: number };
    return r.total;
  }

  startAttempt(taskId: string, model: string, sessionId: string | null = null): Attempt {
    return this.tx(() => {
      const { next } = this.db
        .query("SELECT COALESCE(MAX(n), 0) + 1 AS next FROM attempts WHERE task_id = ?")
        .get(taskId) as { next: number };
      const row = this.db
        .query(
          `INSERT INTO attempts (task_id, n, model, session_id, outcome, tokens, started_at)
           VALUES (?, ?, ?, ?, 'running', ?, ?) RETURNING *`,
        )
        .get(taskId, next, model, sessionId, JSON.stringify(ZERO_TOKENS), this.now()) as AttemptRow;
      this.addEvent(taskId, "attempt.started", { n: next, model });
      return toAttempt(row);
    });
  }

  updateAttempt(
    id: number,
    patch: { sessionId?: string; costUsd?: number; costEstimated?: boolean; tokens?: TokenUsage },
  ): Attempt {
    const row = this.db
      .query(
        `UPDATE attempts SET
           session_id = COALESCE(?, session_id),
           cost_usd = COALESCE(?, cost_usd),
           cost_estimated = COALESCE(?, cost_estimated),
           tokens = COALESCE(?, tokens)
         WHERE id = ? RETURNING *`,
      )
      .get(
        patch.sessionId ?? null,
        patch.costUsd ?? null,
        patch.costEstimated === undefined ? null : patch.costEstimated ? 1 : 0,
        patch.tokens ? JSON.stringify(patch.tokens) : null,
        id,
      ) as AttemptRow | null;
    if (!row) throw new NotFoundError(`no attempt with id ${id}`);
    return toAttempt(row);
  }

  finishAttempt(
    id: number,
    outcome: Exclude<AttemptOutcome, "running">,
    extra: { verification?: Record<string, unknown>; costUsd?: number; tokens?: TokenUsage } = {},
  ): Attempt {
    return this.tx(() => {
      if (extra.costUsd !== undefined || extra.tokens) this.updateAttempt(id, extra);
      const row = this.db
        .query(
          "UPDATE attempts SET outcome = ?, verification = ?, ended_at = ? WHERE id = ? RETURNING *",
        )
        .get(
          outcome,
          extra.verification ? JSON.stringify(extra.verification) : null,
          this.now(),
          id,
        ) as AttemptRow | null;
      if (!row) throw new NotFoundError(`no attempt with id ${id}`);
      const attempt = toAttempt(row);
      this.addEvent(attempt.taskId, "attempt.finished", {
        n: attempt.n,
        model: attempt.model,
        outcome,
      });
      return attempt;
    });
  }

  /** Attempts started at or after a point in time, oldest first. */
  attemptsSince(since: number): Attempt[] {
    return (
      this.db
        .query("SELECT * FROM attempts WHERE started_at >= ? ORDER BY started_at, id")
        .all(since) as AttemptRow[]
    ).map(toAttempt);
  }

  listAttempts(taskId: string): Attempt[] {
    return (
      this.db
        .query("SELECT * FROM attempts WHERE task_id = ? ORDER BY n")
        .all(taskId) as AttemptRow[]
    ).map(toAttempt);
  }
}

function migrate(db: Database): void {
  const { user_version: current } = db.query("PRAGMA user_version").get() as {
    user_version: number;
  };
  if (current > MIGRATIONS.length) {
    throw new Error(
      `state.db schema version ${current} is newer than this fanout build supports (${MIGRATIONS.length}); upgrade fanout`,
    );
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    })();
  }
}
