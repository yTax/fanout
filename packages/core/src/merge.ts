import type { TaskKind } from "@fanout/shared";
import { git, gitRaw } from "./git.ts";
import { samePath } from "./paths.ts";

export class IntegrationError extends Error {
  override name = "IntegrationError";
  constructor(
    message: string,
    readonly conflicts: string[] = [],
  ) {
    super(message);
  }
}

/** `git commit-tree` ignores commit.gpgsign, so signing has to be requested explicitly. */
async function signFlag(cwd: string): Promise<string[]> {
  const r = await gitRaw(cwd, ["config", "--type=bool", "--get", "commit.gpgsign"]);
  return r.stdout.trim() === "true" ? ["-S"] : [];
}

async function revParse(cwd: string, ref: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
}

/**
 * Commits everything in the worktree to its task branch. Returns the new HEAD, or the current
 * HEAD if there was nothing to commit.
 */
export async function commitWorktree(worktreePath: string, message: string): Promise<string> {
  await git(worktreePath, ["add", "--all"]);
  const staged = await gitRaw(worktreePath, ["diff", "--cached", "--quiet"]);
  if (staged.code === 1) {
    await git(worktreePath, ["commit", "--quiet", "--no-verify", "-m", message]);
  }
  return revParse(worktreePath, "HEAD");
}

const PREFIX: Record<TaskKind, string> = {
  feature: "feat",
  bugfix: "fix",
  refactor: "refactor",
  tests: "test",
  docs: "docs",
  boilerplate: "chore",
  migration: "chore",
  perf: "perf",
  concurrency: "fix",
  other: "chore",
};

export function defaultCommitMessage(kind: TaskKind, title: string): string {
  const subject = title.trim().replace(/\.$/, "");
  if (/^[a-z]+(\([^)]*\))?!?:\s/.test(subject)) return subject;
  return `${PREFIX[kind]}: ${subject.charAt(0).toLowerCase()}${subject.slice(1)}`;
}

async function checkedOutAt(repoRoot: string, branch: string): Promise<string | null> {
  const out = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  for (const block of out.trim().split(/\n\n+/)) {
    const lines = block.split("\n");
    if (lines.includes(`branch refs/heads/${branch}`)) {
      return lines.find((l) => l.startsWith("worktree "))?.slice(9) ?? null;
    }
  }
  return null;
}

export interface IntegrateOptions {
  repoRoot: string;
  baseBranch: string;
  taskBranch: string;
  strategy: "squash" | "merge" | "keep-branch";
  message: string;
  /** Worktrees fanout owns; a base branch checked out in one of them is treated as not checked out. */
  ignoreCheckouts?: string[];
}

export interface IntegrateResult {
  commit: string | null;
  strategy: IntegrateOptions["strategy"];
  /** Path of the user's checkout that was fast-forwarded, if the base was checked out. */
  updatedCheckout: string | null;
}

/**
 * True when merging the task branch into the base would change nothing, which means its
 * changes are already there (for example, squash-merged before the daemon stopped).
 */
export async function alreadyIntegrated(
  repoRoot: string,
  baseBranch: string,
  taskBranch: string,
): Promise<boolean> {
  const baseTip = await revParse(repoRoot, `refs/heads/${baseBranch}`);
  const taskTip = await revParse(repoRoot, `refs/heads/${taskBranch}`);
  const mt = await gitRaw(repoRoot, [
    "merge-tree",
    "--write-tree",
    "--no-messages",
    baseTip,
    taskTip,
  ]);
  if (mt.code !== 0) return false;
  const merged = mt.stdout.trim().split("\n")[0];
  return merged === (await git(repoRoot, ["rev-parse", `${baseTip}^{tree}`])).trim();
}

/**
 * Lands a task branch on its base branch without touching any working tree except, when the
 * base is checked out, a fast-forward that git itself refuses if it would overwrite local
 * changes.
 */
export async function integrate(opts: IntegrateOptions): Promise<IntegrateResult> {
  if (opts.strategy === "keep-branch") {
    return { commit: null, strategy: opts.strategy, updatedCheckout: null };
  }
  const { repoRoot } = opts;
  const baseTip = await revParse(repoRoot, `refs/heads/${opts.baseBranch}`);
  const taskTip = await revParse(repoRoot, `refs/heads/${opts.taskBranch}`);

  const mt = await gitRaw(repoRoot, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    baseTip,
    taskTip,
  ]);
  if (mt.code === 1) {
    const conflicts = mt.stdout.trim().split("\n").slice(1).filter(Boolean);
    throw new IntegrationError(
      `${opts.taskBranch} conflicts with ${opts.baseBranch} in: ${conflicts.join(", ")}`,
      conflicts,
    );
  }
  if (mt.code !== 0) {
    throw new IntegrationError(
      `git merge-tree failed (${mt.code}): ${mt.stderr.trim()}. fanout needs git 2.38 or later.`,
    );
  }
  const tree = mt.stdout.trim().split("\n")[0]!;

  const parents = opts.strategy === "merge" ? ["-p", baseTip, "-p", taskTip] : ["-p", baseTip];
  const commit = (
    await git(repoRoot, [
      "commit-tree",
      ...(await signFlag(repoRoot)),
      tree,
      ...parents,
      "-m",
      opts.message,
    ])
  ).trim();

  let checkout = await checkedOutAt(repoRoot, opts.baseBranch);
  if (checkout && opts.ignoreCheckouts?.some((p) => samePath(p, checkout!))) checkout = null;

  if (!checkout) {
    const r = await gitRaw(repoRoot, [
      "update-ref",
      "-m",
      `fanout: ${opts.strategy} ${opts.taskBranch}`,
      `refs/heads/${opts.baseBranch}`,
      commit,
      baseTip,
    ]);
    if (r.code !== 0) {
      throw new IntegrationError(
        `${opts.baseBranch} moved while merging; approve again. (${r.stderr.trim()})`,
      );
    }
    return { commit, strategy: opts.strategy, updatedCheckout: null };
  }

  const ff = await gitRaw(checkout, ["merge", "--ff-only", "--quiet", commit]);
  if (ff.code !== 0) {
    throw new IntegrationError(
      `${opts.baseBranch} is checked out at ${checkout} and git refused to update it: ${ff.stderr.trim()} Commit or stash the local changes there, then approve again.`,
    );
  }
  return { commit, strategy: opts.strategy, updatedCheckout: checkout };
}
