import { expect, test } from "bun:test";
import { Config, resolveContract, type Task, ZERO_TOKENS } from "@fanout/shared";
import { fill, renderRevision, renderWorkerBrief } from "../src/prompts/index.ts";

const task: Task = {
  id: "t1",
  parentId: null,
  title: "Add a --json flag",
  brief: "Add a --json flag to `fanout status`.\n",
  kind: "feature",
  tags: [],
  contract: {
    ...resolveContract(Config.parse({}).contract),
    commands: { test: "bun test", lint: null, typecheck: "tsc --noEmit" },
    acceptance: ["prints valid JSON", "keeps the text output unchanged"],
  },
  model: "deepseek",
  interactionMode: "review_at_end",
  baseBranch: "main",
  dependsOn: [],
  status: "running",
  statusReason: null,
  sessionId: null,
  worktreePath: null,
  branch: null,
  pendingQuestion: null,
  handoffPath: null,
  result: null,
  costUsd: 0,
  costEstimated: false,
  tokens: ZERO_TOKENS,
  createdAt: 0,
  updatedAt: 0,
};

test("worker brief includes the task, criteria, commands and limits", () => {
  const brief = renderWorkerBrief(task, "/wt/t1");
  expect(brief).toContain("git worktree at /wt/t1");
  expect(brief).toContain("# Task: Add a --json flag");
  expect(brief).toContain("- prints valid JSON");
  expect(brief).toContain("- `tsc --noEmit`\n- `bun test`");
  expect(brief).toContain("at most 25 files");
  expect(brief).toContain("`.env*`");
  expect(brief).toContain("Do not ask questions");
  expect(brief).not.toMatch(/\{\{\w+\}\}/);
});

test("brief says so when no commands are configured", () => {
  const brief = renderWorkerBrief(
    {
      ...task,
      contract: { ...task.contract, commands: { test: null, lint: null, typecheck: null } },
    },
    "/wt",
  );
  expect(brief).toContain("No commands are configured");
});

test("interactive modes allow the question tool", () => {
  expect(renderWorkerBrief({ ...task, interactionMode: "ask_when_unsure" }, "/wt")).toContain(
    "ask using your question tool",
  );
});

test("revision prompt carries the feedback", () => {
  expect(renderRevision("  Rename the flag to --format json.  ")).toContain(
    "asked for the following:\n\nRename the flag to --format json.\n",
  );
});

test("fill leaves unknown placeholders alone and does not re-expand values", () => {
  expect(fill("{{a}} {{b}}", { a: "{{b}}" })).toBe("{{b}} {{b}}");
});
