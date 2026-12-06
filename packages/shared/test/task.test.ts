import { expect, test } from "bun:test";
import { isTerminal, TaskStatus } from "../src/task.ts";

test("terminal statuses", () => {
  const terminal = TaskStatus.options.filter(isTerminal);
  expect(terminal.sort()).toEqual(["cancelled", "failed", "merged", "rejected"]);
});

test("interrupted tasks are recoverable, not terminal", () => {
  expect(isTerminal("interrupted")).toBe(false);
});
