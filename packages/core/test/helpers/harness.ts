import { setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, type ConfigInput, type TaskStatus } from "@fanout/shared";
import { TaskEngine } from "../../src/engine.ts";
import { HttpBackend } from "../../src/opencode/backend.ts";
import { Store } from "../../src/store.ts";
import { WorktreeManager } from "../../src/worktrees.ts";
import { FakeOpenCode } from "../fake-opencode.ts";
import { createTestRepo, type TestRepo } from "./repo.ts";

// A task lifecycle runs dozens of git processes, and process start-up on Windows CI runners is
// slow; Bun's 5s default is too tight for tests built on this harness.
setDefaultTimeout(30_000);

export const BUN = JSON.stringify(process.execPath);

/** A shell command that succeeds only if `file` exists in the working directory. */
export function requireFile(file: string): string {
  return `${BUN} -e "process.exit(require('fs').existsSync('${file}') ? 0 : 1)"`;
}

export interface Harness {
  repo: TestRepo;
  fake: FakeOpenCode;
  backend: HttpBackend;
  store: Store;
  engine: TaskEngine;
  worktrees: WorktreeManager;
  config: Config;
  stateDir: string;
  worktreeDir: string;
  waitForStatus(id: string, status: TaskStatus | TaskStatus[], timeoutMs?: number): Promise<void>;
  /** Stops the engine and starts a new one on the same store, as a daemon restart would. */
  restart(): Promise<void>;
  cleanup(): Promise<void>;
}

export async function createHarness(config: ConfigInput = {}): Promise<Harness> {
  const repo = await createTestRepo();
  const scratch = mkdtempSync(join(tmpdir(), "fanout-h-"));
  const stateDir = join(scratch, "state");
  const worktreeDir = join(scratch, "worktrees");
  mkdirSync(stateDir, { recursive: true });

  const fake = new FakeOpenCode({ password: "pw" }).start();
  const backend = new HttpBackend({
    mode: "attach",
    url: fake.url,
    username: "opencode",
    passwordEnv: "PW",
    cwd: repo.root,
    env: { PW: "pw" },
    reconnect: { minMs: 20, maxMs: 50 },
  });
  await backend.start();

  const cfg = Config.parse(config);
  const store = Store.open(join(stateDir, "state.db"));
  const worktrees = new WorktreeManager({
    repoRoot: repo.root,
    dir: worktreeDir,
    branchPrefix: cfg.worktrees.branchPrefix,
  });
  const newEngine = () =>
    new TaskEngine({
      store,
      backend,
      worktrees,
      config: cfg,
      repoRoot: repo.root,
      stateDir,
      commandTimeoutMs: 60_000,
    });
  const engine = newEngine();
  await engine.start();

  const h: Harness = {
    repo,
    fake,
    backend,
    store,
    engine,
    worktrees,
    config: cfg,
    stateDir,
    worktreeDir,
    async waitForStatus(id, status, timeoutMs = 20_000) {
      const want = Array.isArray(status) ? status : [status];
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const t = store.getTask(id);
        if (t && want.includes(t.status)) return;
        await Bun.sleep(20);
      }
      const t = store.getTask(id);
      throw new Error(
        `task ${id} did not reach ${want.join("/")}; it is ${t?.status} (${t?.statusReason})`,
      );
    },
    async restart() {
      await h.engine.stop();
      h.engine = newEngine();
      await h.engine.start();
    },
    async cleanup() {
      await h.engine.stop();
      await backend.stop();
      await fake.stop();
      store.close();
      repo.cleanup();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
  return h;
}
