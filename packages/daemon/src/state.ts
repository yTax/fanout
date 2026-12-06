import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export interface DaemonInfo {
  pid: number;
  url: string;
  token: string;
  projectRoot: string;
  version: string;
  startedAt: number;
}

export function stateDirFor(projectRoot: string): string {
  return join(projectRoot, ".fanout");
}

/**
 * Creates .fanout/ with a .gitignore of its own, so the project's .gitignore needs no entry.
 * Only config.json is left visible to git, as a project config is meant to be committed.
 */
export function ensureStateDir(projectRoot: string): string {
  const dir = stateDirFor(projectRoot);
  mkdirSync(dir, { recursive: true });
  const ignore = join(dir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*\n!config.json\n");
  return dir;
}

export function daemonInfoPath(projectRoot: string): string {
  return join(stateDirFor(projectRoot), "daemon.json");
}

export function readDaemonInfo(projectRoot: string): DaemonInfo | null {
  try {
    return JSON.parse(readFileSync(daemonInfoPath(projectRoot), "utf8")) as DaemonInfo;
  } catch {
    return null;
  }
}

export function writeDaemonInfo(projectRoot: string, info: DaemonInfo): void {
  const path = daemonInfoPath(projectRoot);
  writeFileSync(path, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  // writeFileSync only applies the mode when it creates the file.
  try {
    chmodSync(path, 0o600);
  } catch {}
}

export function removeDaemonInfo(projectRoot: string, pid: number): void {
  if (readDaemonInfo(projectRoot)?.pid === pid)
    rmSync(daemonInfoPath(projectRoot), { force: true });
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class AlreadyRunningError extends Error {
  override name = "AlreadyRunningError";
  constructor(readonly pid: number) {
    super(`a fanout daemon is already running for this project (pid ${pid})`);
  }
}

/** One daemon per project. Returns a release function. */
export function acquireLock(projectRoot: string): () => void {
  const path = join(stateDirFor(projectRoot), "daemon.lock");
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const holder = Number(readFileSync(path, "utf8").trim());
    if (holder && holder !== process.pid && isProcessAlive(holder)) {
      throw new AlreadyRunningError(holder);
    }
    rmSync(path, { force: true });
    fd = openSync(path, "wx");
  }
  writeSync(fd, String(process.pid));
  closeSync(fd);
  return () => {
    try {
      if (Number(readFileSync(path, "utf8").trim()) === process.pid) rmSync(path, { force: true });
    } catch {}
  };
}
