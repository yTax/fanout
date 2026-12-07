import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { ChangedFile } from "@fanout/shared";
import { branchExists, git, gitRaw } from "./git.ts";
import { canonicalPath, samePath } from "./paths.ts";

export function userCacheDir(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32" && env.LOCALAPPDATA) return env.LOCALAPPDATA;
  return env.XDG_CACHE_HOME || join(home, ".cache");
}

/**
 * Default location is outside the repository so the project's own tools (test runners,
 * typecheckers, file watchers) never pick up the task copies.
 */
export function resolveWorktreeDir(
  configured: string | null,
  repoRoot: string,
  cacheDir: string = userCacheDir(),
): string {
  if (configured) return isAbsolute(configured) ? configured : resolve(repoRoot, configured);
  const real = canonicalPath(repoRoot);
  const hash = createHash("sha256").update(real.toLowerCase()).digest("hex").slice(0, 8);
  return join(cacheDir, "fanout", "worktrees", `${basename(real)}-${hash}`);
}

export interface Worktree {
  path: string;
  branch: string;
}

export type FileChange = ChangedFile;

export interface WorktreeManagerOptions {
  repoRoot: string;
  dir: string;
  branchPrefix: string;
}

const STATUS: Record<string, FileChange["status"]> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "type-changed",
};

export class WorktreeManager {
  readonly repoRoot: string;
  readonly dir: string;
  readonly branchPrefix: string;

  constructor(opts: WorktreeManagerOptions) {
    this.repoRoot = canonicalPath(opts.repoRoot);
    this.dir = canonicalPath(opts.dir);
    this.branchPrefix = opts.branchPrefix;
  }

  pathFor(taskId: string): string {
    return join(this.dir, taskId);
  }

  branchFor(taskId: string): string {
    return `${this.branchPrefix}${taskId}`;
  }

  async list(): Promise<{ path: string; branch: string | null; head: string }[]> {
    const out = await git(this.repoRoot, ["worktree", "list", "--porcelain"]);
    const entries: { path: string; branch: string | null; head: string }[] = [];
    for (const block of out.trim().split(/\n\n+/)) {
      const lines = block.split("\n");
      const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
      if (!path) continue;
      const head = lines.find((l) => l.startsWith("HEAD "))?.slice(5) ?? "";
      const ref = lines.find((l) => l.startsWith("branch "))?.slice(7);
      entries.push({ path, head, branch: ref ? ref.replace(/^refs\/heads\//, "") : null });
    }
    return entries;
  }

  async isRegistered(path: string): Promise<boolean> {
    return (await this.list()).some((w) => samePath(w.path, path));
  }

  /** Idempotent: if the worktree and branch already exist (e.g. after a crash), they are reused. */
  async create(taskId: string, baseRef: string): Promise<Worktree> {
    const path = this.pathFor(taskId);
    const branch = this.branchFor(taskId);
    if (await this.isRegistered(path)) {
      if (existsSync(path)) return { path, branch };
      await git(this.repoRoot, ["worktree", "prune"]);
    }
    if (await branchExists(this.repoRoot, branch)) {
      await git(this.repoRoot, ["worktree", "add", path, branch]);
    } else {
      await git(this.repoRoot, ["worktree", "add", "-b", branch, path, baseRef]);
    }
    return { path, branch };
  }

  async remove(taskId: string, opts: { deleteBranch: boolean }): Promise<void> {
    const path = this.pathFor(taskId);
    // On Windows a file another process still has open (a language server, an indexer, a virus
    // scanner looking at a fresh node_modules) blocks deletion for a moment, so retry.
    for (let i = 0; i < 4 && (await this.isRegistered(path)); i++) {
      const r = await gitRaw(this.repoRoot, ["worktree", "remove", "--force", path]);
      if (r.code === 0) break;
      await Bun.sleep(250 * (i + 1));
    }
    if (existsSync(path)) {
      rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
    await git(this.repoRoot, ["worktree", "prune"]);
    if (opts.deleteBranch && (await branchExists(this.repoRoot, this.branchFor(taskId)))) {
      await git(this.repoRoot, ["branch", "-D", this.branchFor(taskId)]);
    }
  }

  /** The commit the task branch forked from, so later commits on the base are not counted. */
  async forkPoint(worktreePath: string, baseRef: string): Promise<string> {
    return (await git(worktreePath, ["merge-base", baseRef, "HEAD"])).trim();
  }

  /** Stages everything in the worktree, including untracked files, so diffs see new files. */
  private async stageAll(worktreePath: string): Promise<void> {
    await git(worktreePath, ["add", "--all"]);
  }

  async changedFiles(worktreePath: string, baseRef: string): Promise<FileChange[]> {
    await this.stageAll(worktreePath);
    const base = await this.forkPoint(worktreePath, baseRef);
    const [nameStatus, numstat] = await Promise.all([
      git(worktreePath, ["diff", "--cached", "--name-status", "-M", "-z", base]),
      git(worktreePath, ["diff", "--cached", "--numstat", "-M", "-z", base]),
    ]);

    const counts = new Map<string, { additions: number | null; deletions: number | null }>();
    const ns = numstat.split("\0");
    for (let i = 0; i < ns.length; i++) {
      const head = ns[i];
      if (!head) continue;
      const [add, del, path] = head.split("\t");
      const toNum = (s: string | undefined) => (s === undefined || s === "-" ? null : Number(s));
      if (path === "") {
        // Renames in -z numstat: "add\tdel\t" then old path, then new path.
        const newPath = ns[i + 2];
        i += 2;
        if (newPath) counts.set(newPath, { additions: toNum(add), deletions: toNum(del) });
      } else if (path !== undefined) {
        counts.set(path, { additions: toNum(add), deletions: toNum(del) });
      }
    }

    const changes: FileChange[] = [];
    const parts = nameStatus.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const code = parts[i];
      if (!code) continue;
      const kind = STATUS[code[0]!] ?? "modified";
      if (kind === "renamed" || kind === "copied") {
        const oldPath = parts[++i]!;
        const path = parts[++i]!;
        changes.push({ path, oldPath, status: kind, ...(counts.get(path) ?? nullCounts) });
      } else {
        const path = parts[++i]!;
        changes.push({ path, status: kind, ...(counts.get(path) ?? nullCounts) });
      }
    }
    return changes;
  }

  async diff(worktreePath: string, baseRef: string): Promise<string> {
    await this.stageAll(worktreePath);
    const base = await this.forkPoint(worktreePath, baseRef);
    return git(worktreePath, ["diff", "--cached", "--binary", "-M", base]);
  }

  async hasChanges(worktreePath: string, baseRef: string): Promise<boolean> {
    await this.stageAll(worktreePath);
    const base = await this.forkPoint(worktreePath, baseRef);
    const r = await gitRaw(worktreePath, ["diff", "--cached", "--quiet", base]);
    return r.code === 1;
  }

  /** Drops edits and untracked files (not ignored ones, such as node_modules) since HEAD. */
  async discardUncommitted(worktreePath: string): Promise<void> {
    await git(worktreePath, ["reset", "--hard", "--quiet", "HEAD"]);
    await git(worktreePath, ["clean", "-fd", "--quiet"]);
  }

  /** Diff of a task branch against its fork point, for tasks whose worktree is gone. */
  async branchDiff(branch: string, baseRef: string): Promise<string> {
    return git(this.repoRoot, ["diff", "--binary", "-M", `${baseRef}...${branch}`]);
  }
}

const nullCounts = { additions: null, deletions: null };
