import { describe, expect, test } from "bun:test";
import { isTerminal, TaskStatus } from "@fanout/shared";
import { assertTransition, canTransition, TRANSITIONS, TransitionError } from "../src/state.ts";

describe("task state machine", () => {
  test("happy path from queued to merged", () => {
    const path: TaskStatus[] = [
      "queued",
      "preparing",
      "running",
      "verifying",
      "awaiting_review",
      "approved",
      "merged",
    ];
    for (let i = 1; i < path.length; i++) expect(canTransition(path[i - 1]!, path[i]!)).toBe(true);
  });

  test("retry, escalation, question and revision loops", () => {
    expect(canTransition("verifying", "retrying")).toBe(true);
    expect(canTransition("retrying", "running")).toBe(true);
    expect(canTransition("verifying", "escalating")).toBe(true);
    expect(canTransition("escalating", "running")).toBe(true);
    expect(canTransition("running", "needs_input")).toBe(true);
    expect(canTransition("needs_input", "running")).toBe(true);
    expect(canTransition("awaiting_review", "revising")).toBe(true);
    expect(canTransition("revising", "running")).toBe(true);
  });

  test("terminal states have no way out", () => {
    for (const s of TaskStatus.options) {
      if (isTerminal(s)) expect(TRANSITIONS[s]).toEqual([]);
      else expect(TRANSITIONS[s].length).toBeGreaterThan(0);
    }
  });

  test("every non-terminal state can be cancelled", () => {
    for (const s of TaskStatus.options) {
      if (!isTerminal(s) && s !== "approved") expect(canTransition(s, "cancelled")).toBe(true);
    }
  });

  test("work in flight can be interrupted and resumed", () => {
    for (const s of ["preparing", "running", "verifying", "retrying", "escalating"] as const) {
      expect(canTransition(s, "interrupted")).toBe(true);
    }
    expect(canTransition("interrupted", "running")).toBe(true);
  });

  test("cannot skip verification", () => {
    expect(canTransition("running", "awaiting_review")).toBe(false);
    expect(() => assertTransition("running", "merged")).toThrow(TransitionError);
  });
});
