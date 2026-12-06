import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalPath, repoRoot, samePath } from "@fanout/core";
import { DaemonClient } from "./client.ts";
import { ensureStateDir, isProcessAlive, readDaemonInfo } from "./state.ts";

export interface EnsureDaemonOptions {
  cwd: string;
  /** Command that starts `fanout daemon run`, without that subcommand. */
  command: string[];
  env?: Record<string, string | undefined>;
  startTimeoutMs?: number;
}

export class DaemonStartError extends Error {
  override name = "DaemonStartError";
}

/** The current daemon for the project, if one is running and answering. */
export async function connectDaemon(projectRoot: string): Promise<DaemonClient | null> {
  const info = readDaemonInfo(projectRoot);
  if (!info || !isProcessAlive(info.pid)) return null;
  const client = DaemonClient.from(info);
  try {
    const health = await client.health(AbortSignal.timeout(3000));
    return health.ok && samePath(health.projectRoot, projectRoot) ? client : null;
  } catch {
    return null;
  }
}

function tail(path: string, lines = 20): string {
  try {
    return readFileSync(path, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/**
 * Returns a client for the project's daemon, starting one in the background if needed. If two
 * callers race, the daemon's own lock lets one start and both end up on the same daemon.
 */
export async function ensureDaemon(opts: EnsureDaemonOptions): Promise<DaemonClient> {
  const projectRoot = canonicalPath(await repoRoot(opts.cwd));
  const existing = await connectDaemon(projectRoot);
  if (existing) return existing;

  const stateDir = ensureStateDir(projectRoot);
  const logPath = join(stateDir, "daemon.log");
  const logFd = openSync(logPath, "a");
  const [cmd, ...args] = opts.command;
  if (!cmd) throw new DaemonStartError("no command to start the daemon with");
  const child = spawn(cmd, [...args, "daemon", "run"], {
    cwd: projectRoot,
    env: { ...process.env, ...opts.env },
    detached: true,
    windowsHide: true,
    stdio: ["ignore", logFd, logFd],
  });
  closeSync(logFd);
  let exitCode: number | null = null;
  child.on("exit", (code) => {
    exitCode = code ?? -1;
  });
  child.unref();

  const deadline = Date.now() + (opts.startTimeoutMs ?? 60_000);
  while (Date.now() < deadline) {
    const client = await connectDaemon(projectRoot);
    if (client) return client;
    // A losing racer exits right away; keep polling for the winner's daemon.json.
    if (exitCode !== null && !readDaemonInfo(projectRoot)) {
      const log = tail(logPath);
      if (!/already running/.test(log)) {
        throw new DaemonStartError(
          `the fanout daemon exited with code ${exitCode} during start-up. Last log lines (${logPath}):\n${log}`,
        );
      }
    }
    await Bun.sleep(150);
  }
  throw new DaemonStartError(
    `the fanout daemon did not come up within ${Math.round((opts.startTimeoutMs ?? 60_000) / 1000)}s. See ${logPath}:\n${tail(logPath)}`,
  );
}
