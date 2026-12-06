import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalPath, samePath } from "../src/paths.ts";
import { WorktreeManager } from "../src/worktrees.ts";
import { createTestRepo } from "./helpers/repo.ts";

const base = mkdtempSync(join(tmpdir(), "fanout-long-directory-name-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** The 8.3 short form of a Windows path, or null if the volume does not create short names. */
function shortPath(p: string): string | null {
  const r = Bun.spawnSync([
    "powershell",
    "-NoProfile",
    "-Command",
    `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${p.replaceAll("'", "''")}').ShortPath`,
  ]);
  const out = r.stdout.toString().trim();
  return r.exitCode === 0 && out && out.toLowerCase() !== p.toLowerCase() ? out : null;
}

describe("canonicalPath", () => {
  test("resolves paths that do not exist yet through their nearest existing parent", () => {
    const p = join(base, "not", "there", "yet");
    expect(existsSync(p)).toBe(false);
    expect(canonicalPath(p)).toBe(join(canonicalPath(base), "not", "there", "yet"));
  });

  test("treats trailing separators and relative segments as the same path", () => {
    expect(samePath(join(base, "a", ".."), `${base}/`)).toBe(true);
  });
});

describe.if(process.platform === "win32")("Windows 8.3 short paths", () => {
  // describe bodies run during collection even when skipped, so guard the lookup itself.
  const short = process.platform === "win32" ? shortPath(base) : null;

  test.if(short !== null)("expand to the long form git reports", () => {
    expect(samePath(short!, base)).toBe(true);
    expect(canonicalPath(join(short!, "child")).toLowerCase()).toBe(
      join(canonicalPath(base), "child").toLowerCase(),
    );
  });

  test.if(short !== null)("work as the worktree directory", async () => {
    const repo = await createTestRepo();
    try {
      const wm = new WorktreeManager({ repoRoot: repo.root, dir: short!, branchPrefix: "fanout/" });
      const wt = await wm.create("t1", "main");
      expect(await wm.isRegistered(wt.path)).toBe(true);
      expect(await wm.create("t1", "main")).toEqual(wt);
      await wm.remove("t1", { deleteBranch: true });
      expect(existsSync(wt.path)).toBe(false);
    } finally {
      repo.cleanup();
    }
  });
});
