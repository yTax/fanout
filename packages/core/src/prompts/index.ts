/// <reference path="../text-modules.d.ts" />
import type { Task, VerificationResult } from "@fanout/shared";
import escalate from "./escalate.md" with { type: "text" };
import retry from "./retry.md" with { type: "text" };
import revise from "./revise.md" with { type: "text" };
import worker from "./worker.md" with { type: "text" };

/** Why an attempt did not pass: fanout's checks failed, or the model call itself did. */
export type AttemptFailure =
  | { kind: "verification"; result: VerificationResult }
  | { kind: "worker"; error: string };

export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => values[key] ?? match);
}

const QUESTION_RULE: Record<Task["interactionMode"], string> = {
  review_at_end:
    "Do not ask questions. Where something is ambiguous, choose the most reasonable option and list the assumption in your summary.",
  ask_when_unsure:
    "If you are blocked on a genuine ambiguity that changes the result, ask using your question tool. For anything minor, decide and list the assumption in your summary.",
  plan_first:
    "If you are blocked on a genuine ambiguity that changes the result, ask using your question tool.",
};

export function renderWorkerBrief(task: Task, directory: string): string {
  const { contract } = task;
  const commands = (["typecheck", "lint", "test"] as const)
    .map((name) => contract.commands[name])
    .filter((c): c is string => Boolean(c))
    .map((c) => `- \`${c}\``);
  return fill(worker, {
    directory,
    title: task.title,
    brief: task.brief.trim(),
    acceptance: contract.acceptance.length
      ? contract.acceptance.map((a) => `- ${a}`).join("\n")
      : "None beyond the task description.",
    commands: commands.length
      ? commands.join("\n")
      : "- No commands are configured. Changes are checked for scope only, so make sure the code is correct.",
    maxFilesChanged: String(contract.maxFilesChanged),
    forbiddenPaths: contract.forbiddenPaths.length
      ? contract.forbiddenPaths.map((p) => `\`${p}\``).join(", ")
      : "(none)",
    questionRule: QUESTION_RULE[task.interactionMode],
  });
}

export function renderRevision(feedback: string): string {
  return fill(revise, { feedback: feedback.trim() });
}

export function describeFailure(failure: AttemptFailure): string {
  if (failure.kind === "worker") return `The model call failed: ${failure.error}`;
  return failure.result.checks
    .filter((c) => !c.passed)
    .map((c) => {
      const lines = [`- ${c.name}: ${c.detail}`];
      if (c.command) lines.push(`  Command: \`${c.command}\``);
      if (c.tail?.trim()) lines.push("", "```", c.tail.trimEnd(), "```");
      return lines.join("\n");
    })
    .join("\n\n");
}

export function renderRetry(failure: AttemptFailure): string {
  return fill(retry, { failures: describeFailure(failure) });
}

/** The prompt for the next model on the ladder, which starts a fresh session. */
export function renderEscalation(
  task: Task,
  directory: string,
  failure: AttemptFailure,
  diff: string,
): string {
  return fill(escalate, {
    brief: renderWorkerBrief(task, directory),
    failures: describeFailure(failure),
    diff: diff.trim() ? `\`\`\`diff\n${diff.trimEnd()}\n\`\`\`` : "No changes were made.",
  });
}
