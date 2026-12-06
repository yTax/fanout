import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchExists, currentBranch, git } from "../src/git.ts";
import { resolveWorktreeDir, userCacheDir, WorktreeManager } from "../src/worktrees.ts";
import { createTestRepo, TEST_GIT_ENV, type TestRepo } from "./helpers/repo.ts";

let repo: TestRepo;
let wtDir: string;
let wm: WorktreeManager;

beforeEach(async () => {
  repo = await createTestRepo();
  wtDir = mkdtempSync(join(tmpdir(), "fanout-wt-"));
  wm = new WorktreeManager({ repoRoot: repo.root, dir: wtDir, branchPrefix: "fanout/" });
});
afterEach(() => {
  repo.cleanup();
  rmSync(wtDir, { recursive: true, force: true });
});

describe("resolveWorktreeDir", () => {
  test("defaults to a per-repo folder in the cache dir, outside the repo", () => {
    const dir = resolveWorktreeDir(null, repo.root, "/cache");
    expect(dir.startsWith(join("/cache", "fanout", "worktrees", "project-"))).toBe(true);
    expect(dir.startsWith(repo.root)).toBe(false);
    expect(resolveWorktreeDir(null, repo.root, "/cache")).toBe(dir);
  });

  test("resolves a relative configured dir against the repo root", () => {
    expect(resolveWorktreeDir("../wt", repo.root)).toBe(join(repo.root, "..", "wt"));
  });

  test("cache dir follows platform conventions", () => {
    expect(userCacheDir({ LOCALAPPDATA: "C:\\L" }, "C:\\h", "win32")).toBe("C:\\L");
    expect(userCacheDir({ XDG_CACHE_HOME: "/x" }, "/h", "linux")).toBe("/x");
    expect(userCacheDir({}, "/h", "linux")).toBe(join("/h", ".cache"));
  });
});

describe("WorktreeManager", () => {
  test("creates a worktree on a new task branch", async () => {
    const wt = await wm.create("t1", "main");
    expect(wt.branch).toBe("fanout/t1");
    expect(existsSync(join(wt.path, "README.md"))).toBe(true);
    expect(await currentBranch(wt.path)).toBe("fanout/t1");
    expect(await wm.isRegistered(wt.path)).toBe(true);
  });

  test("create is idempotent", async () => {
    const a = await wm.create("t1", "main");
    const b = await wm.create("t1", "main");
    expect(b).toEqual(a);
  });

  test("re-attaches an existing branch when its worktree folder was lost", async () => {
    const wt = await wm.create("t1", "main");
    writeFileSync(join(wt.path, "kept.txt"), "x\n");
    await git(wt.path, ["add", "--all"]);
    await git(wt.path, ["-c", "commit.gpgsign=false", "commit", "-qm", "work"], {
      env: TEST_GIT_ENV,
    });
    rmSync(wt.path, { recursive: true, force: true });

    const again = await wm.create("t1", "main");
    expect(existsSync(join(again.path, "kept.txt"))).toBe(true);
  });

  test("reports added, modified, deleted and untracked files against the fork point", async () => {
    const wt = await wm.create("t1", "main");
    writeFileSync(join(wt.path, "src", "a.ts"), "export const a = 2;\nexport const b = 3;\n");
    writeFileSync(join(wt.path, "new file.ts"), "x\n");
    rmSync(join(wt.path, "README.md"));

    // Moving the base forward must not show up as task changes.
    repo.write("unrelated.txt", "later\n");
    await repo.commit("base moves on");

    const changes = await wm.changedFiles(wt.path, "main");
    const byPath = Object.fromEntries(changes.map((c) => [c.path, c]));
    expect(Object.keys(byPath).sort()).toEqual(["README.md", "new file.ts", "src/a.ts"]);
    expect(byPath["src/a.ts"]).toMatchObject({ status: "modified", additions: 2, deletions: 1 });
    expect(byPath["new file.ts"]).toMatchObject({ status: "added", additions: 1 });
    expect(byPath["README.md"]?.status).toBe("deleted");

    const diff = await wm.diff(wt.path, "main");
    expect(diff).toContain("+export const b = 3;");
    expect(diff).not.toContain("unrelated.txt");
    expect(await wm.hasChanges(wt.path, "main")).toBe(true);
  });

  test("detects renames", async () => {
    const wt = await wm.create("t1", "main");
    await git(wt.path, ["mv", "src/a.ts", "src/renamed.ts"]);
    const changes = await wm.changedFiles(wt.path, "main");
    expect(changes).toEqual([
      {
        path: "src/renamed.ts",
        oldPath: "src/a.ts",
        status: "renamed",
        additions: 0,
        deletions: 0,
      },
    ]);
  });

  test("an untouched worktree has no changes", async () => {
    const wt = await wm.create("t1", "main");
    expect(await wm.hasChanges(wt.path, "main")).toBe(false);
    expect(await wm.changedFiles(wt.path, "main")).toEqual([]);
  });

  test("remove deletes the worktree and optionally the branch", async () => {
    const a = await wm.create("t1", "main");
    const b = await wm.create("t2", "main");
    await wm.remove("t1", { deleteBranch: true });
    await wm.remove("t2", { deleteBranch: false });
    expect(existsSync(a.path)).toBe(false);
    expect(existsSync(b.path)).toBe(false);
    expect(await branchExists(repo.root, "fanout/t1")).toBe(false);
    expect(await branchExists(repo.root, "fanout/t2")).toBe(true);
    await wm.remove("t1", { deleteBranch: true });
  });
});
