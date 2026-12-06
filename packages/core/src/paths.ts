import { existsSync, realpathSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

/**
 * Absolute path with symlinks resolved and, on Windows, 8.3 short names (C:\Users\RUNNER~1)
 * expanded, so it compares equal to the paths git prints. Works for paths that do not exist
 * yet by resolving their nearest existing ancestor.
 */
export function canonicalPath(p: string): string {
  const abs = resolve(p);
  let existing = abs;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return abs;
    existing = parent;
  }
  const real = realpathSync.native(existing);
  const rest = relative(existing, abs);
  return rest ? join(real, rest) : real;
}

export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => normalize(canonicalPath(p)).replace(/[\\/]+$/, "");
  return process.platform === "win32"
    ? norm(a).toLowerCase() === norm(b).toLowerCase()
    : norm(a) === norm(b);
}
