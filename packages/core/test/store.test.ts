import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, resolveContract } from "@fanout/shared";
import type { FanoutEvent } from "../src/events.ts";
import { TASK_ID_PATTERN } from "../src/ids.ts";
import { TransitionError } from "../src/state.ts";
import { type NewTask, NotFoundError, Store } from "../src/store.ts";

let dir: string;
let store: Store;
let clock: number;

const input: NewTask = {
  title: "add --json flag",
  brief: "Add a --json flag to the status command.",
  kind: "feature",
  tags: ["cli"],
  contract: resolveContract(Config.parse({}).contract),
  model: "deepseek",
  interactionMode: "review_at_end",
  baseBranch: "main",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fanout-store-"));
  clock = 1_800_000_000_000;
  store = Store.open(join(dir, "state.db"), { now: () => clock++ });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Store", () => {
  test("migrates a fresh database", () => {
    expect(store.schemaVersion).toBe(2);
  });

  test("upgrades a version 1 database and keeps its tasks", () => {
    const t = store.createTask(input);
    const a = store.startAttempt(t.id, "deepseek");
    store.updateAttempt(a.id, { costUsd: 0.5 });
    store.close();
    // Turn the file back into what the first release wrote.
    const raw = new Database(join(dir, "state.db"));
    raw.exec("ALTER TABLE tasks DROP COLUMN cost_estimated");
    raw.exec("ALTER TABLE attempts DROP COLUMN cost_estimated");
    raw.exec("PRAGMA user_version = 1");
    raw.close();

    store = Store.open(join(dir, "state.db"), { now: () => clock++ });
    expect(store.schemaVersion).toBe(2);
    expect(store.requireTask(t.id)).toMatchObject({ title: input.title, costEstimated: false });
    expect(store.listAttempts(t.id)[0]).toMatchObject({ costUsd: 0.5, costEstimated: false });
  });

  test("spendSince adds up attempts started from a point in time", () => {
    const t = store.createTask(input);
    const first = store.startAttempt(t.id, "deepseek");
    store.updateAttempt(first.id, { costUsd: 0.25 });
    const since = clock;
    const second = store.startAttempt(t.id, "deepseek");
    store.updateAttempt(second.id, { costUsd: 0.5, costEstimated: true });
    expect(store.spendSince(0)).toBeCloseTo(0.75);
    expect(store.spendSince(since)).toBeCloseTo(0.5);
    expect(store.listAttempts(t.id)[1]?.costEstimated).toBe(true);
  });

  test("creates and reads back a task", () => {
    const t = store.createTask(input);
    expect(t.id).toMatch(TASK_ID_PATTERN);
    expect(t.status).toBe("queued");
    expect(store.getTask(t.id)).toEqual(t);
    expect(t.tags).toEqual(["cli"]);
    expect(t.contract.maxFilesChanged).toBe(25);
    expect(t.tokens.input).toBe(0);
  });

  test("task ids sort by creation time", () => {
    const a = store.createTask(input);
    const b = store.createTask(input);
    expect(store.listTasks().map((t) => t.id)).toEqual([a.id, b.id]);
  });

  test("transitions are validated and recorded as events", () => {
    const t = store.createTask(input);
    store.transition(t.id, "preparing");
    const running = store.transition(t.id, "running", { patch: { sessionId: "ses_1" } });
    expect(running.status).toBe("running");
    expect(running.sessionId).toBe("ses_1");
    expect(() => store.transition(t.id, "merged")).toThrow(TransitionError);
    expect(store.requireTask(t.id).status).toBe("running");

    const types = store.events({ taskId: t.id }).map((e) => [e.type, e.payload.to ?? null]);
    expect(types).toEqual([
      ["task.created", null],
      ["task.status", "preparing"],
      ["task.status", "running"],
    ]);
  });

  test("events are published only after the transaction commits", () => {
    const seen: FanoutEvent[] = [];
    store.bus.subscribe((e) => seen.push(e));
    const t = store.createTask(input);
    expect(seen.map((e) => e.type)).toEqual(["task.created"]);

    seen.length = 0;
    expect(() =>
      store.tx(() => {
        store.transition(t.id, "preparing");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(seen).toEqual([]);
    expect(store.requireTask(t.id).status).toBe("queued");
  });

  test("a failed nested transaction drops only its own events", () => {
    const t = store.createTask(input);
    const seen: string[] = [];
    store.bus.subscribe((e) => seen.push(e.type));
    store.tx(() => {
      store.addEvent(t.id, "outer");
      try {
        store.tx(() => {
          store.addEvent(t.id, "inner");
          throw new Error("inner failed");
        });
      } catch {}
    });
    expect(seen).toEqual(["outer"]);
    expect(store.events({ taskId: t.id }).map((e) => e.type)).toEqual(["task.created", "outer"]);
  });

  test("patches json and scalar fields", () => {
    const t = store.createTask(input);
    const q = { source: "form" as const, question: "red or blue?", askedAt: 1 };
    const u = store.updateTask(t.id, {
      pendingQuestion: q,
      costUsd: 0.12,
      worktreePath: "/w",
    });
    expect(u.pendingQuestion).toEqual(q);
    expect(u.costUsd).toBe(0.12);
    expect(store.updateTask(t.id, { pendingQuestion: null }).pendingQuestion).toBeNull();
  });

  test("filters tasks by status", () => {
    const a = store.createTask(input);
    store.createTask(input);
    store.transition(a.id, "preparing");
    expect(store.listTasks({ status: ["preparing"] }).map((t) => t.id)).toEqual([a.id]);
    expect(store.listTasks({ status: ["queued", "preparing"] })).toHaveLength(2);
  });

  test("attempts are numbered per task", () => {
    const t = store.createTask(input);
    const a1 = store.startAttempt(t.id, "deepseek", "ses_a");
    store.finishAttempt(a1.id, "failed_verification", {
      verification: { test: "failed" },
      costUsd: 0.01,
    });
    const a2 = store.startAttempt(t.id, "glm");
    expect(a2.n).toBe(2);
    store.updateAttempt(a2.id, { sessionId: "ses_b", costUsd: 0.02 });
    const list = store.listAttempts(t.id);
    expect(list.map((a) => [a.n, a.model, a.outcome, a.sessionId])).toEqual([
      [1, "deepseek", "failed_verification", "ses_a"],
      [2, "glm", "running", "ses_b"],
    ]);
    expect(list[0]?.costUsd).toBe(0.01);
    expect(list[0]?.verification).toEqual({ test: "failed" });
    expect(list[0]?.endedAt).not.toBeNull();
  });

  test("unknown ids raise NotFoundError", () => {
    expect(() => store.requireTask("nope")).toThrow(NotFoundError);
    expect(() => store.updateTask("nope", { costUsd: 1 })).toThrow(NotFoundError);
  });

  test("state survives reopening the database", () => {
    const t = store.createTask(input);
    store.transition(t.id, "preparing");
    store.close();
    store = Store.open(join(dir, "state.db"));
    expect(store.requireTask(t.id).status).toBe("preparing");
    expect(store.events().length).toBe(2);
  });
});
