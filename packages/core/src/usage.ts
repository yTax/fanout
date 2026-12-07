import type { Attempt, Task, TaskUsage, UsageReport, UsageTotals } from "@fanout/shared";
import { formatUsd, type Pricing, priceTokens, sumTokens } from "./cost.ts";

export interface UsageInput {
  /** Every attempt of the project. */
  attempts: readonly Attempt[];
  task: (id: string) => Task | null;
  sessionStartedAt: number;
  budgetUsd: number;
  orchestratorPricing: Pricing | null;
}

function totals(attempts: readonly Attempt[], orchestrator: Pricing | null): UsageTotals {
  const tokens = sumTokens(attempts.map((a) => a.tokens));
  return {
    costUsd: attempts.reduce((sum, a) => sum + a.costUsd, 0),
    costEstimated: attempts.some((a) => a.costEstimated),
    tokens,
    attempts: attempts.length,
    tasks: new Set(attempts.map((a) => a.taskId)).size,
    orchestratorEstimateUsd: orchestrator ? priceTokens(tokens, orchestrator) : null,
  };
}

function groupBy<K>(attempts: readonly Attempt[], key: (a: Attempt) => K): Map<K, Attempt[]> {
  const groups = new Map<K, Attempt[]>();
  for (const a of attempts) {
    const list = groups.get(key(a));
    if (list) list.push(a);
    else groups.set(key(a), [a]);
  }
  return groups;
}

export function usageReport(input: UsageInput): UsageReport {
  const { attempts, orchestratorPricing: pricing } = input;
  const session = attempts.filter((a) => a.startedAt >= input.sessionStartedAt);
  const sessionTotals = totals(session, pricing);

  const byModel = [...groupBy(attempts, (a) => a.model)]
    .map(([model, list]) => ({ model, ...totals(list, pricing) }))
    .sort((a, b) => b.costUsd - a.costUsd);

  const byTask: TaskUsage[] = [];
  for (const [id, list] of groupBy(session, (a) => a.taskId)) {
    const task = input.task(id);
    if (!task) continue;
    byTask.push({
      id,
      title: task.title,
      status: task.status,
      model: task.model,
      attempts: list.length,
      costUsd: list.reduce((sum, a) => sum + a.costUsd, 0),
      costEstimated: list.some((a) => a.costEstimated),
    });
  }
  byTask.sort((a, b) => b.costUsd - a.costUsd);

  return {
    session: {
      ...sessionTotals,
      since: input.sessionStartedAt,
      budgetUsd: input.budgetUsd,
      remainingUsd: Math.max(0, input.budgetUsd - sessionTotals.costUsd),
    },
    project: totals(attempts, pricing),
    byModel,
    byTask,
  };
}

function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function cost(t: { costUsd: number; costEstimated: boolean }): string {
  return `${formatUsd(t.costUsd)}${t.costEstimated ? " (estimated)" : ""}`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function scope(t: UsageTotals): string {
  return `${cost(t)} over ${plural(t.tasks, "task")}, ${plural(t.attempts, "attempt")}`;
}

/** A plain-text usage report for people and orchestrators. */
export function formatUsageReport(r: UsageReport): string {
  const lines = [
    `This session (since ${new Date(r.session.since).toISOString()}): ${scope(r.session)}.`,
    `Session budget: ${formatUsd(r.session.budgetUsd)}, ${formatUsd(r.session.remainingUsd)} left.`,
    `Project total: ${scope(r.project)}.`,
  ];
  if (r.session.costEstimated || r.project.costEstimated) {
    lines.push(
      "Estimated costs are tokens priced from the model catalog, for plans that report no cost.",
    );
  }
  if (r.project.orchestratorEstimateUsd !== null) {
    lines.push(
      "",
      `Orchestrator-only estimate: ${formatUsd(r.session.orchestratorEstimateUsd ?? 0)} this session, ${formatUsd(r.project.orchestratorEstimateUsd)} for the project.`,
      "This prices the workers' tokens at orchestratorPricing. It is a rough estimate: the orchestrator would not have used the same number of tokens.",
    );
  }
  if (r.byModel.length) {
    lines.push("", "By model (project):");
    for (const m of r.byModel) {
      const t = m.tokens;
      lines.push(
        `- ${m.model}: ${scope(m)}; tokens ${formatCount(t.input)} in, ${formatCount(t.output + t.reasoning)} out, ${formatCount(t.cacheRead)} cache read`,
      );
    }
  }
  if (r.byTask.length) {
    lines.push("", "Tasks this session:");
    for (const t of r.byTask) {
      lines.push(
        `- ${t.id} ${t.title} (${t.status}, ${t.model}, ${plural(t.attempts, "attempt")}): ${cost(t)}`,
      );
    }
  }
  return lines.join("\n");
}
