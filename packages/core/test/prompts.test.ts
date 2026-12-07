import { expect, test } from "bun:test";
import { Config, resolveContract, type Task, ZERO_TOKENS } from "@fanout/shared";
import {
  type AttemptFailure,
  describeFailure,
  fill,
  parseQuestionMarker,
  renderEscalation,
  renderPlanApproved,
  renderPlanBrief,
  renderPlanRevision,
  renderRetry,
  renderRevision,
  renderWorkerBrief,
} from "../src/prompts/index.ts";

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

const failedChecks: AttemptFailure = {
  kind: "verification",
  result: {
    passed: false,
    summary: "failed: test",
    files: [],
    checks: [
      { name: "changes", passed: true, detail: "1 file changed" },
      {
        name: "test",
        passed: false,
        detail: "exit code 1",
        command: "bun test",
        tail: "expected 2, got 3\n",
      },
    ],
  },
};

test("a failure lists only the checks that failed, with their output", () => {
  const text = describeFailure(failedChecks);
  expect(text).toBe("- test: exit code 1\n  Command: `bun test`\n\n```\nexpected 2, got 3\n```");
  expect(describeFailure({ kind: "worker", error: "rate limited" })).toBe(
    "The model call failed: rate limited",
  );
});

test("retry prompt carries the failures and forbids weakening the checks", () => {
  const text = renderRetry(failedChecks);
  expect(text).toContain("- test: exit code 1");
  expect(text).toContain("Do not weaken, skip or delete tests");
});

test("escalation prompt repeats the brief and shows the earlier work", () => {
  const text = renderEscalation(renderWorkerBrief(task, "/wt/t1"), failedChecks, "+added line\n");
  expect(text).toContain("# Task: Add a --json flag");
  expect(text).toContain("## Earlier attempts");
  expect(text).toContain("```diff\n+added line\n```");
  expect(renderEscalation(renderWorkerBrief(task, "/wt/t1"), failedChecks, "")).toContain(
    "No changes were made.",
  );
});

test("without a question tool the brief asks for a question block", () => {
  const brief = renderWorkerBrief({ ...task, interactionMode: "ask_when_unsure" }, "/wt", {
    nativeQuestions: false,
  });
  expect(brief).toContain("<<QUESTION>>");
  expect(brief).not.toContain("question tool");
  expect(renderWorkerBrief(task, "/wt", { nativeQuestions: false })).toContain(
    "Do not ask questions",
  );
});

test("plan brief asks for a plan and no changes", () => {
  const text = renderPlanBrief({ ...task, interactionMode: "plan_first" }, "/wt");
  expect(text).toContain("# Task: Add a --json flag");
  expect(text).toContain("## First, a plan\n\nDo not change any files yet.");
});

test("plan approval carries edits when there are any", () => {
  expect(renderPlanApproved()).toStartWith("Your plan is approved.\n\nBuild it now");
  expect(renderPlanApproved("  Skip the docs.  ")).toStartWith(
    "Your plan is approved. Make these changes to it first:\n\nSkip the docs.\n\nBuild it now",
  );
  expect(renderPlanRevision("Use the existing parser.")).toContain("Use the existing parser.");
});

test("parses the last question block of a reply", () => {
  const reply = `I looked at the parser.

<<QUESTION>>
question: Should --json include finished tasks?
options: [yes, no]
context: The table hides them by default.
The API returns all of them.
<<END>>`;
  expect(parseQuestionMarker(reply)).toEqual({
    question: "Should --json include finished tasks?",
    options: ["yes", "no"],
    context: "The table hides them by default.\nThe API returns all of them.",
  });
  expect(
    parseQuestionMarker("<<QUESTION>>\nquestion: Which one?\noptions: a, b | c\n<<END>>"),
  ).toEqual({
    question: "Which one?",
    options: ["a, b", "c"],
  });
  expect(parseQuestionMarker("<<QUESTION>>\nIs this fine?\n<<END>>")).toEqual({
    question: "Is this fine?",
  });
  expect(parseQuestionMarker("No questions. Done.")).toBeNull();
  expect(parseQuestionMarker("<<QUESTION>>\n<<END>>")).toBeNull();
});
