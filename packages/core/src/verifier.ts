import { join } from "node:path";
import type { CheckResult, Contract, VerificationResult } from "@fanout/shared";
import { firstMatch } from "./sandbox.ts";
import { runShell } from "./shell.ts";
import type { WorktreeManager } from "./worktrees.ts";

export interface VerifyOptions {
  worktrees: WorktreeManager;
  worktreePath: string;
  baseRef: string;
  contract: Contract;
  /** Directory for full command logs. */
  logDir: string;
  commandTimeoutMs?: number;
}

const COMMAND_ORDER = ["typecheck", "lint", "test"] as const;

/**
 * Checks a worker's result against its contract. Commands run here, in the worktree; whatever
 * the worker said about its own test runs is not taken into account.
 */
export async function verify(opts: VerifyOptions): Promise<VerificationResult> {
  const { contract } = opts;
  const files = await opts.worktrees.changedFiles(opts.worktreePath, opts.baseRef);
  const checks: CheckResult[] = [];

  checks.push(
    files.length > 0
      ? { name: "changes", passed: true, detail: `${files.length} file(s) changed` }
      : { name: "changes", passed: false, detail: "the worker made no changes" },
  );

  const violations: string[] = [];
  for (const f of files) {
    for (const path of f.oldPath ? [f.path, f.oldPath] : [f.path]) {
      const rule = firstMatch(path, contract.forbiddenPaths);
      if (rule) violations.push(`${path} (matches ${rule})`);
    }
  }
  checks.push(
    violations.length
      ? {
          name: "forbiddenPaths",
          passed: false,
          detail: `touched forbidden paths: ${violations.join(", ")}`,
        }
      : { name: "forbiddenPaths", passed: true, detail: "no forbidden paths touched" },
  );

  checks.push(
    files.length > contract.maxFilesChanged
      ? {
          name: "maxFilesChanged",
          passed: false,
          detail: `${files.length} files changed, limit is ${contract.maxFilesChanged}`,
        }
      : {
          name: "maxFilesChanged",
          passed: true,
          detail: `${files.length} of at most ${contract.maxFilesChanged} files changed`,
        },
  );

  const timeoutMs = opts.commandTimeoutMs ?? 10 * 60_000;
  for (const name of COMMAND_ORDER) {
    const command = contract.commands[name];
    if (!command) continue;
    const r = await runShell({
      command,
      cwd: opts.worktreePath,
      timeoutMs,
      logPath: join(opts.logDir, `${name}.log`),
    });
    const passed = r.exitCode === 0 && !r.timedOut;
    checks.push({
      name,
      passed,
      detail: r.timedOut
        ? `timed out after ${Math.round(timeoutMs / 1000)}s`
        : `exit code ${r.exitCode}`,
      command,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      durationMs: r.durationMs,
      tail: r.tail,
      logPath: r.logPath,
    });
  }

  const failed = checks.filter((c) => !c.passed);
  return {
    passed: failed.length === 0,
    summary: failed.length
      ? `failed: ${failed.map((c) => `${c.name} (${c.detail})`).join("; ")}`
      : `passed ${checks.length} checks`,
    checks,
    files,
  };
}
