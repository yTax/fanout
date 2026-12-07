import { expect, test } from "bun:test";
import { type Attempt, Config, resolveContract, type Task, ZERO_TOKENS } from "@fanout/shared";
import { formatUsageReport, usageReport } from "../src/usage.ts";

let nextId = 1;
function attempt(taskId: string, model: string, costUsd: number, startedAt: number, extra = {}) {
  return {
    id: nextId++,
    taskId,
    n: 1,
    model,
    sessionId: null,
    outcome: "passed",
    costUsd,
    costEstimated: false,
    tokens: { ...ZERO_TOKENS, input: 1_000_000, output: 100_000 },
    verification: null,
    startedAt,
    endedAt: null,
    ...extra,
  } satisfies Attempt;
}

const task = (id: string, title: string) =>
  ({
    id,
    title,
    status: "merged",
    model: "deepseek",
    contract: resolveContract(Config.parse({}).contract),
  }) as Task;

const tasks = new Map([
  ["old", task("old", "Earlier work")],
  ["a", task("a", "Add a flag")],
  ["b", task("b", "Fix a bug")],
]);

const attempts = [
  attempt("old", "glm", 1, 100),
  attempt("a", "deepseek", 0.2, 1000, { costEstimated: true }),
  attempt("b", "deepseek", 0.1, 1001),
  attempt("b", "glm", 0.5, 1002),
];

const report = (pricing: { inputPerMTok: number; outputPerMTok: number } | null = null) =>
  usageReport({
    attempts,
    task: (id) => tasks.get(id) ?? null,
    sessionStartedAt: 1000,
    budgetUsd: 2,
    orchestratorPricing: pricing,
  });

test("splits session from project totals", () => {
  const r = report();
  expect(r.session).toMatchObject({ attempts: 3, tasks: 2, costEstimated: true, since: 1000 });
  expect(r.session.costUsd).toBeCloseTo(0.8);
  expect(r.session.remainingUsd).toBeCloseTo(1.2);
  expect(r.project).toMatchObject({ attempts: 4, tasks: 3 });
  expect(r.project.costUsd).toBeCloseTo(1.8);
  expect(r.project.tokens.input).toBe(4_000_000);
  expect(r.session.orchestratorEstimateUsd).toBeNull();
});

test("groups the project by model and the session by task, most expensive first", () => {
  const r = report();
  expect(r.byModel.map((m) => [m.model, m.attempts])).toEqual([
    ["glm", 2],
    ["deepseek", 2],
  ]);
  expect(r.byTask.map((t) => [t.id, t.attempts, t.costEstimated])).toEqual([
    ["b", 2, false],
    ["a", 1, true],
  ]);
});

test("prices the same tokens for the orchestrator estimate", () => {
  const r = report({ inputPerMTok: 3, outputPerMTok: 15 });
  // Per attempt: 1M input at $3 and 100k output at $15.
  expect(r.session.orchestratorEstimateUsd).toBeCloseTo(3 * 4.5);
  expect(r.project.orchestratorEstimateUsd).toBeCloseTo(4 * 4.5);
});

test("the text report labels estimates", () => {
  const text = formatUsageReport(report({ inputPerMTok: 3, outputPerMTok: 15 }));
  expect(text).toContain(
    "This session (since 1970-01-01T00:00:01.000Z): $0.8000 (estimated) over 2 tasks, 3 attempts.",
  );
  expect(text).toContain("Session budget: $2.00, $1.20 left.");
  expect(text).toContain(
    "Orchestrator-only estimate: $13.50 this session, $18.00 for the project.",
  );
  expect(text).toContain("rough estimate");
  expect(text).toContain(
    "- glm: $1.50 over 2 tasks, 2 attempts; tokens 2.0M in, 200.0k out, 0 cache read",
  );
  expect(text).toContain("- a Add a flag (merged, deepseek, 1 attempt): $0.2000 (estimated)");
  expect(formatUsageReport(report())).not.toContain("Orchestrator-only");
});
