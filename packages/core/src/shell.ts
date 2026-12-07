import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface ShellResult {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Last lines of combined stdout and stderr. */
  tail: string;
  logPath: string | null;
}

export interface ShellOptions {
  command: string;
  cwd: string;
  timeoutMs: number;
  logPath?: string;
  env?: Record<string, string | undefined>;
  tailLines?: number;
}

function killProcessTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], {
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      });
    } else {
      // The child leads its own process group (detached), so this reaches everything it started.
      process.kill(-pid, "SIGKILL");
    }
  } catch {}
}

/** Runs a command line through the platform shell (sh on POSIX, cmd.exe on Windows). */
export function runShell(opts: ShellOptions): Promise<ShellResult> {
  const maxLines = opts.tailLines ?? 60;
  const started = performance.now();
  if (opts.logPath) mkdirSync(dirname(opts.logPath), { recursive: true });
  const log = opts.logPath ? createWriteStream(opts.logPath) : null;
  log?.write(`$ ${opts.command}\n`);

  const child = spawn(opts.command, {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env, CI: "1", FORCE_COLOR: "0" },
    shell: true,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });

  const lines: string[] = [];
  let partial = "";
  const onData = (buf: Buffer) => {
    log?.write(buf);
    partial += buf.toString("utf8");
    const parts = partial.split(/\r?\n/);
    partial = parts.pop() ?? "";
    for (const line of parts) {
      lines.push(line);
      if (lines.length > maxLines) lines.shift();
    }
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.pid) killProcessTree(child.pid);
  }, opts.timeoutMs);

  return new Promise((resolve) => {
    const finish = (exitCode: number | null) => {
      clearTimeout(timer);
      if (partial) {
        lines.push(partial);
        if (lines.length > maxLines) lines.shift();
      }
      const durationMs = Math.round(performance.now() - started);
      const footer = timedOut
        ? `\n[fanout] timed out after ${opts.timeoutMs}ms\n`
        : `\n[fanout] exit code ${exitCode}\n`;
      const result: ShellResult = {
        command: opts.command,
        exitCode: timedOut ? null : exitCode,
        timedOut,
        durationMs,
        tail: lines.join("\n"),
        logPath: opts.logPath ?? null,
      };
      if (log) log.end(footer, () => resolve(result));
      else resolve(result);
    };
    child.on("error", (err) => {
      lines.push(`[fanout] failed to start: ${err.message}`);
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}
