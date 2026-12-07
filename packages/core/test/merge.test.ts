import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/git.ts";
import {
  alreadyIntegrated,
  commitWorktree,
  defaultCommitMessage,
  IntegrationError,
  integrate,
} from "../src/merge.ts";
import { WorktreeManager } from "../src/worktrees.ts";
import { createTestRepo, type TestRepo } from "./helpers/repo.ts";

let repo: TestRepo;
let wtDir: string;
let wm: WorktreeManager;

beforeEach(async () => {
  repo = await createTestRepo();
  wtDir = mkdtempSync(join(tmpdir(), "fanout-mwt-"));
  wm = new WorktreeManager({ repoRoot: repo.root, dir: wtDir, branchPrefix: "fanout/" });
});
afterEach(() => {
  repo.cleanup();
  rmSync(wtDir, { recursive: true, force: true });
});

async function taskWithChange(id: string, file: string, content: string) {
  const wt = await wm.create(id, "main");
  writeFileSync(join(wt.path, file), content);
  await commitWorktree(wt.path, `wip ${id}`);
  return wt;
}

const log = async (ref = "main") =>
  (await git(repo.root, ["log", "--format=%s|%P", ref])).trim().split("\n");

describe("commitWorktree", () => {
  test("commits all changes including new files, and is a no-op when clean", async () => {
    const wt = await wm.create("t1", "main");
    const before = (await git(wt.path, ["rev-parse", "HEAD"])).trim();
    expect(await commitWorktree(wt.path, "nothing")).toBe(before);
    writeFileSync(join(wt.path, "new.ts"), "x\n");
    const after = await commitWorktree(wt.path, "add new");
    expect(after).not.toBe(before);
    expect((await git(wt.path, ["status", "--porcelain"])).trim()).toBe("");
  });
});

describe("integrate", () => {
  test("squash lands one commit on an unchecked-out base", async () => {
    await repo.git("switch", "-q", "-c", "elsewhere");
    await taskWithChange("t1", "b.ts", "b\n");
    const r = await integrate({
      repoRoot: repo.root,
      baseBranch: "main",
      taskBranch: "fanout/t1",
      strategy: "squash",
      message: "feat: add b",
    });
    expect(r.updatedCheckout).toBeNull();
    const [top] = await log();
    expect(top!.split("|")[0]).toBe("feat: add b");
    expect(top!.split("|")[1]!.split(" ")).toHaveLength(1);
    expect(await git(repo.root, ["show", "main:b.ts"])).toBe("b\n");
  });

  test("merge strategy records both parents", async () => {
    await repo.git("switch", "-q", "-c", "elsewhere");
    await taskWithChange("t1", "b.ts", "b\n");
    await integrate({
      repoRoot: repo.root,
      baseBranch: "main",
      taskBranch: "fanout/t1",
      strategy: "merge",
      message: "merge t1",
    });
    expect((await log())[0]!.split("|")[1]!.split(" ")).toHaveLength(2);
  });

  test("incorporates base changes made after the task forked", async () => {
    await taskWithChange("t1", "b.ts", "b\n");
    repo.write("c.ts", "c\n");
    await repo.commit("base moved");
    await integrate({
      repoRoot: repo.root,
      baseBranch: "main",
      taskBranch: "fanout/t1",
      strategy: "squash",
      message: "feat: b",
    });
    expect(await git(repo.root, ["show", "main:b.ts"])).toBe("b\n");
    expect(await git(repo.root, ["show", "main:c.ts"])).toBe("c\n");
  });

  test("refuses conflicting changes and leaves the base alone", async () => {
    await taskWithChange("t1", "README.md", "task version\n");
    repo.write("README.md", "base version\n");
    await repo.commit("base edit");
    const before = await log();
    const err = await integrate({
      repoRoot: repo.root,
      baseBranch: "main",
      taskBranch: "fanout/t1",
      strategy: "squash",
      message: "x",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(IntegrationError);
    expect(err.conflicts).toEqual(["README.md"]);
    expect(await log()).toEqual(before);
  });

  test("fast-forwards a checked-out base and keeps unrelated local edits", async () => {
    await taskWithChange("t1", "b.ts", "b\n");
    repo.write("src/a.ts", "local edit\n");
    const r = await integrate({
      repoRoot: repo.root,
      baseBranch: "main",
      taskBranch: "fanout/t1",
      strategy: "squash",
      message: "feat: b",
    });
    expect(r.updatedCheckout).not.toBeNull();
    expect(readFileSync(join(repo.root, "b.ts"), "utf8")).toBe("b\n");
    expect(readFileSync(join(repo.root, "src/a.ts"), "utf8")).toBe("local edit\n");
  });

  test("refuses to overwrite uncommitted edits in a checked-out base", async () => {
    await taskWithChange("t1", "src/a.ts", "task edit\n");
    repo.write("src/a.ts", "my unsaved work\n");
    const err = await integrate({
      repoRoot: repo.root,
      baseBranch: "main",
      taskBranch: "fanout/t1",
      strategy: "squash",
      message: "x",
    }).catch((e) => e);
    expect(err).toBeInstanceOf(IntegrationError);
    expect(err.message).toContain("Commit or stash");
    expect(readFileSync(join(repo.root, "src/a.ts"), "utf8")).toBe("my unsaved work\n");
    expect((await log())[0]).toStartWith("init|");
  });

  test.if(Bun.which("ssh-keygen") !== null)(
    "signs the landed commit when the repo has commit.gpgsign set",
    async () => {
      const keyDir = mkdtempSync(join(tmpdir(), "fanout-key-"));
      try {
        const key = join(keyDir, "id");
        const gen = Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]);
        expect(gen.exitCode).toBe(0);
        await repo.git("config", "gpg.format", "ssh");
        await repo.git("config", "user.signingkey", `${key}.pub`);
        await repo.git("config", "commit.gpgsign", "true");
        await repo.git("switch", "-q", "-c", "elsewhere");
        await taskWithChange("t1", "b.ts", "b\n");
        const r = await integrate({
          repoRoot: repo.root,
          baseBranch: "main",
          taskBranch: "fanout/t1",
          strategy: "squash",
          message: "feat: b",
        });
        expect(await git(repo.root, ["cat-file", "-p", r.commit!])).toContain("gpgsig");
      } finally {
        rmSync(keyDir, { recursive: true, force: true });
      }
    },
  );

  test("keep-branch changes nothing", async () => {
    await taskWithChange("t1", "b.ts", "b\n");
    const before = await log();
    const r = await integrate({
      repoRoot: repo.root,
      baseBranch: "main",
      taskBranch: "fanout/t1",
      strategy: "keep-branch",
      message: "x",
    });
    expect(r.commit).toBeNull();
    expect(await log()).toEqual(before);
  });
});

test("default commit messages use a conventional prefix from the task kind", () => {
  expect(defaultCommitMessage("feature", "Add a --json flag.")).toBe("feat: add a --json flag");
  expect(defaultCommitMessage("bugfix", "handle empty input")).toBe("fix: handle empty input");
  expect(defaultCommitMessage("tests", "fix: already prefixed")).toBe("fix: already prefixed");
});

describe("alreadyIntegrated", () => {
  test("is false until the branch's changes are on the base, then true", async () => {
    const wt = await taskWithChange("t9", "nine.txt", "9\n");
    expect(await alreadyIntegrated(repo.root, "main", wt.branch)).toBe(false);
    repo.write("other.txt", "unrelated\n");
    await repo.commit("unrelated change on main");
    expect(await alreadyIntegrated(repo.root, "main", wt.branch)).toBe(false);
    await integrate({
      repoRoot: repo.root,
      baseBranch: "main",
      taskBranch: wt.branch,
      strategy: "squash",
      message: "feat: nine",
    });
    expect(await alreadyIntegrated(repo.root, "main", wt.branch)).toBe(true);
  });
});
