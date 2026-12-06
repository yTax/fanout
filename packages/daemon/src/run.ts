import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  canonicalPath,
  createBackend,
  loadConfig,
  repoRoot,
  resolveWorktreeDir,
  Store,
  TaskEngine,
  WorktreeManager,
} from "@fanout/core";
import pkg from "../package.json" with { type: "json" };
import { startDaemonServer } from "./server.ts";
import {
  acquireLock,
  type DaemonInfo,
  ensureStateDir,
  removeDaemonInfo,
  writeDaemonInfo,
} from "./state.ts";

export const DAEMON_VERSION: string = pkg.version;

export interface RunningDaemon {
  info: DaemonInfo;
  /** Resolves when the daemon has shut down. */
  closed: Promise<void>;
  shutdown(): Promise<void>;
}

export interface RunDaemonOptions {
  cwd: string;
  port?: number;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

export async function runDaemon(opts: RunDaemonOptions): Promise<RunningDaemon> {
  const log = opts.log ?? ((line: string) => console.log(`[${new Date().toISOString()}] ${line}`));
  const projectRoot = canonicalPath(await repoRoot(opts.cwd));
  const stateDir = ensureStateDir(projectRoot);
  const releaseLock = acquireLock(projectRoot);

  const cleanups: (() => Promise<void> | void)[] = [releaseLock];
  const runCleanups = async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch (err) {
        log(`shutdown step failed: ${(err as Error).message}`);
      }
    }
  };

  try {
    const { config, sources } = await loadConfig({ projectRoot, env: opts.env });
    log(`project ${projectRoot}; config from ${sources.length ? sources.join(", ") : "defaults"}`);

    const store = Store.open(join(stateDir, "state.db"));
    cleanups.push(() => store.close());

    const backend = createBackend(config.opencode, projectRoot, opts.env);
    await backend.start();
    cleanups.push(() => backend.stop());
    log(`opencode ${config.opencode.mode} mode${backend.url ? ` at ${backend.url}` : ""}`);

    const worktrees = new WorktreeManager({
      repoRoot: projectRoot,
      dir: resolveWorktreeDir(config.worktrees.dir, projectRoot),
      branchPrefix: config.worktrees.branchPrefix,
    });
    const engine = new TaskEngine({
      store,
      backend,
      worktrees,
      config,
      repoRoot: projectRoot,
      stateDir,
    });
    await engine.start();
    cleanups.push(() => engine.stop());

    let resolveClosed: () => void = () => {};
    const closed = new Promise<void>((r) => {
      resolveClosed = r;
    });
    let shuttingDown: Promise<void> | null = null;
    const shutdown = () => {
      shuttingDown ??= (async () => {
        log("shutting down");
        await runCleanups();
        resolveClosed();
      })();
      return shuttingDown;
    };

    const token = randomBytes(32).toString("base64url");
    const startedAt = Date.now();
    const server = startDaemonServer({
      engine,
      store,
      token,
      port: opts.port,
      onShutdown: () => void shutdown(),
      health: () => ({
        ok: true,
        version: DAEMON_VERSION,
        pid: process.pid,
        projectRoot,
        startedAt,
        opencode: { mode: backend.mode, url: backend.url },
        worktreeDir: worktrees.dir,
      }),
    });
    cleanups.push(() => server.stop(true));

    const info: DaemonInfo = {
      pid: process.pid,
      url: `http://127.0.0.1:${server.port}`,
      token,
      projectRoot,
      version: DAEMON_VERSION,
      startedAt,
    };
    writeDaemonInfo(projectRoot, info);
    cleanups.push(() => removeDaemonInfo(projectRoot, process.pid));
    log(`listening on ${info.url}`);

    return { info, closed, shutdown };
  } catch (err) {
    await runCleanups();
    throw err;
  }
}
