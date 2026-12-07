/// <reference path="../text-modules.d.ts" />
import type { Task, VerificationResult } from "@fanout/shared";
import answer from "./answer.md" with { type: "text" };
import escalate from "./escalate.md" with { type: "text" };
import plan from "./plan.md" with { type: "text" };
import planApproved from "./plan-approved.md" with { type: "text" };
import planRevise from "./plan-revise.md" with { type: "text" };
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

const NO_QUESTIONS =
  "Do not ask questions. Where something is ambiguous, choose the most reasonable option and list the assumption in your summary.";

const ASK_WITH_TOOL =
  "If you are blocked on a genuine ambiguity that changes the result, ask using your question tool. For anything minor, decide and list the assumption in your summary.";

const ASK_WITH_MARKER = `If you are blocked on a genuine ambiguity that changes the result, stop and end your reply with this block; the answer comes back in this conversation. For anything minor, decide and list the assumption in your summary.

  <<QUESTION>>
  question: the question
  options: first choice | second choice   (optional)
  context: what you found and why it matters
  <<END>>`;

export interface BriefOptions {
  /** The worker has a question tool that pauses it until the answer arrives. */
  nativeQuestions: boolean;
}

export function renderWorkerBrief(
  task: Task,
  directory: string,
  opts: BriefOptions = { nativeQuestions: true },
): string {
  const { contract } = task;
  const commands = (["typecheck", "lint", "test"] as const)
    .map((name) => contract.commands[name])
    .filter((c): c is string => Boolean(c))
    .map((c) => `- \`${c}\``);
  const questionRule =
    task.interactionMode === "review_at_end"
      ? NO_QUESTIONS
      : opts.nativeQuestions
        ? ASK_WITH_TOOL
        : ASK_WITH_MARKER;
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
    questionRule,
  });
}

/** The first prompt of a plan_first task: the brief, and a request for a plan only. */
export function renderPlanBrief(task: Task, directory: string, opts?: BriefOptions): string {
  return fill(plan, { brief: renderWorkerBrief(task, directory, opts) });
}

export function renderPlanApproved(edits?: string): string {
  return fill(planApproved, {
    edits: edits?.trim() ? ` Make these changes to it first:\n\n${edits.trim()}` : "",
  });
}

export function renderPlanRevision(feedback: string): string {
  return fill(planRevise, { feedback: feedback.trim() });
}

export function renderAnswer(text: string): string {
  return fill(answer, { answer: text.trim() });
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

/**
 * The prompt for the next model on the ladder, which starts a fresh session.
 * `brief` is the first prompt the task was given.
 */
export function renderEscalation(brief: string, failure: AttemptFailure, diff: string): string {
  return fill(escalate, {
    brief,
    failures: describeFailure(failure),
    diff: diff.trim() ? `\`\`\`diff\n${diff.trimEnd()}\n\`\`\`` : "No changes were made.",
  });
}

export interface MarkerQuestion {
  question: string;
  options?: string[];
  context?: string;
}

/**
 * Finds the last <<QUESTION>> ... <<END>> block in a worker's reply. Workers without a
 * question tool use it to ask.
 */
export function parseQuestionMarker(text: string): MarkerQuestion | null {
  const blocks = [...text.matchAll(/<<QUESTION>>([\s\S]*?)<<END>>/g)];
  const body = blocks.at(-1)?.[1];
  if (body === undefined) return null;

  const fields: Record<string, string> = {};
  let key: string | null = null;
  for (const line of body.split("\n")) {
    const m = line.match(/^\s*(question|options|context)\s*:\s*(.*)$/i);
    if (m) {
      key = m[1]!.toLowerCase();
      fields[key] = m[2]!.trim();
    } else if (key && line.trim()) {
      fields[key] = `${fields[key]}\n${line.trim()}`.trim();
    }
  }
  const question = fields.question || body.trim();
  if (!question) return null;

  const out: MarkerQuestion = { question };
  const rawOptions = fields.options?.replace(/^\[|\]$/g, "").trim();
  if (rawOptions) {
    const options = rawOptions
      .split(rawOptions.includes("|") ? "|" : ",")
      .map((o) => o.trim())
      .filter(Boolean);
    if (options.length) out.options = options;
  }
  if (fields.context) out.context = fields.context;
  return out;
}
