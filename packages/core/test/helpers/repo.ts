import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "../../src/git.ts";

// Test repos are throwaway: commits use a fixed identity and skip signing so tests pass
// on machines and CI runners without (or with different) git identity and signing setup.
export const TEST_GIT_ENV = {
  GIT_AUTHOR_NAME: "fanout test",
  GIT_AUTHOR_EMAIL: "test@fanout.invalid",
  GIT_COMMITTER_NAME: "fanout test",
  GIT_COMMITTER_EMAIL: "test@fanout.invalid",
};

export interface TestRepo {
  root: string;
  write(path: string, content: string): void;
  commit(message: string): Promise<void>;
  git(...args: string[]): Promise<string>;
  cleanup(): void;
}

export async function createTestRepo(): Promise<TestRepo> {
  const parent = mkdtempSync(join(tmpdir(), "fanout-repo-"));
  const root = join(parent, "project");
  mkdirSync(root);
  const run = (...args: string[]) => git(root, args, { env: TEST_GIT_ENV });
  await run("init", "-q", "-b", "main");
  const repo: TestRepo = {
    root,
    write(path, content) {
      const full = join(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    },
    async commit(message) {
      await run("add", "--all");
      await run("-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
    },
    git: run,
    cleanup() {
      rmSync(parent, { recursive: true, force: true });
    },
  };
  repo.write("README.md", "# project\n");
  repo.write("src/a.ts", "export const a = 1;\n");
  await repo.commit("init");
  return repo;
}
