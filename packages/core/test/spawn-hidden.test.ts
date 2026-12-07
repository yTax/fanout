import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Glob } from "bun";

// The daemon runs without a console. On Windows, every process it starts without windowsHide
// opens a console window of its own, which flashes on the user's screen for each git command.
test("every spawned process sets windowsHide", () => {
  const root = join(import.meta.dir, "..", "..");
  const missing: string[] = [];
  let calls = 0;
  for (const file of new Glob("*/src/**/*.ts").scanSync(root)) {
    const source = readFileSync(join(root, file), "utf8");
    for (const m of source.matchAll(/\b(?:Bun\.spawnSync|Bun\.spawn|spawn)\(/g)) {
      calls++;
      // The options object follows the command within the call; 800 characters covers it.
      const call = source.slice(m.index, m.index + 800).split(/\n\s*\}\s*\)?;\n/)[0]!;
      if (!call.includes("windowsHide: true")) {
        const line = source.slice(0, m.index).split("\n").length;
        missing.push(`${relative(root, join(root, file))}:${line}`);
      }
    }
  }
  expect(calls).toBeGreaterThan(5);
  expect(missing).toEqual([]);
});
