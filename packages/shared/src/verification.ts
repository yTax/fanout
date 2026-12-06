export type CheckName =
  | "changes"
  | "forbiddenPaths"
  | "maxFilesChanged"
  | "typecheck"
  | "lint"
  | "test";

export interface CheckResult {
  name: CheckName;
  passed: boolean;
  detail: string;
  command?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  /** Last lines of the command output. The full output is in logPath. */
  tail?: string;
  logPath?: string | null;
}

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "copied" | "type-changed";
  oldPath?: string;
  additions: number | null;
  deletions: number | null;
}

export interface VerificationResult {
  passed: boolean;
  summary: string;
  checks: CheckResult[];
  files: ChangedFile[];
}
