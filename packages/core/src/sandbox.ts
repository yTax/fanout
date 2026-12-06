import type { Config, InteractionMode } from "@fanout/shared";
import type { PermissionRule } from "./opencode/types.ts";

// OpenCode evaluates permission rules in order and the last matching rule wins; session rules
// are applied after the agent's own. `edit` resources are paths relative to the session
// directory, and `external_directory` covers any file access outside it (checked against
// OpenCode 2.4.2).

export interface WorkerPermissionInput {
  sandbox: Config["sandbox"];
  forbiddenPaths: readonly string[];
  interactionMode: InteractionMode;
}

export function workerPermissions(input: WorkerPermissionInput): PermissionRule[] {
  const rules: PermissionRule[] = [
    { action: "external_directory", resource: "*", effect: "deny" },
    // The default agent asks before reading .env files. A worker has nobody to ask, so a
    // question would only stall the task.
    { action: "read", resource: "*.env", effect: "deny" },
    { action: "read", resource: "*.env.*", effect: "deny" },
    { action: "read", resource: "*.env.example", effect: "allow" },
    { action: "browser", resource: "*", effect: "deny" },
  ];
  for (const path of input.forbiddenPaths) {
    rules.push({ action: "edit", resource: path, effect: "deny" });
  }
  for (const pattern of input.sandbox.shell.deny) {
    rules.push({ action: "shell", resource: pattern, effect: "deny" });
  }
  if (!input.sandbox.network) {
    rules.push(
      { action: "webfetch", resource: "*", effect: "deny" },
      { action: "websearch", resource: "*", effect: "deny" },
    );
  }
  rules.push({
    action: "question",
    resource: "*",
    effect: input.interactionMode === "review_at_end" ? "deny" : "allow",
  });
  return rules;
}

const globCache = new Map<string, Bun.Glob>();
function glob(pattern: string): Bun.Glob {
  let g = globCache.get(pattern);
  if (!g) {
    g = new Bun.Glob(pattern);
    globCache.set(pattern, g);
  }
  return g;
}

/**
 * gitignore-style matching for repo-relative paths: a pattern without a slash matches the
 * file name at any depth (".env*" matches "config/.env.local"), one with a slash matches from
 * the repository root.
 */
export function matchesPath(path: string, pattern: string): boolean {
  const p = path.replaceAll("\\", "/");
  const pat = pattern.replace(/^\.\//, "").replace(/^\//, "");
  if (glob(pat).match(p)) return true;
  if (!pat.includes("/")) {
    const name = p.slice(p.lastIndexOf("/") + 1);
    return glob(pat).match(name);
  }
  return false;
}

export function firstMatch(path: string, patterns: readonly string[]): string | null {
  return patterns.find((pat) => matchesPath(path, pat)) ?? null;
}
