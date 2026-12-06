import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Config, type Contract, resolveContract } from "@fanout/shared";
import { verify } from "../src/verifier.ts";
import { WorktreeManager } from "../src/worktrees.ts";
import { createTestRepo, type TestRepo } from "./helpers/repo.ts";

let repo: TestRepo;
let wtDir: string;
let logDir: string;
let wm: WorktreeManager;
let path: string;

const bun = JSON.stringify(process.execPath);
const ok = `${bun} -e "console.log('fine')"`;
const bad = `${bun} -e "console.log('2 tests failed'); process.exit(1)"`;

function contract(over: Partial<Contract> = {}): Contract {
  return { ...resolveContract(Config.parse({}).contract), ...over };
}

beforeEach(async () => {
  repo = await createTestRepo();
  wtDir = mkdtempSync(join(tmpdir(), "fanout-vwt-"));
  logDir = mkdtempSync(join(tmpdir(), "fanout-vlog-"));
  wm = new WorktreeManager({ repoRoot: repo.root, dir: wtDir, branchPrefix: "fanout/" });
  path = (await wm.create("t1", "main")).path;
});
afterEach(() => {
  repo.cleanup();
  rmSync(wtDir, { recursive: true, force: true });
  rmSync(logDir, { recursive: true, force: true });
});

const run = (c: Contract) =>
  verify({ worktrees: wm, worktreePath: path, baseRef: "main", contract: c, logDir });

test("passes when there are changes and all commands succeed", async () => {
  writeFileSync(join(path, "src", "b.ts"), "export const b = 1;\n");
  const r = await run(contract({ commands: { test: ok, lint: ok, typecheck: null } }));
  expect(r.passed).toBe(true);
  expect(r.checks.map((c) => c.name)).toEqual([
    "changes",
    "forbiddenPaths",
    "maxFilesChanged",
    "lint",
    "test",
  ]);
  expect(r.files.map((f) => f.path)).toEqual(["src/b.ts"]);
});

test("fails when the worker changed nothing", async () => {
  const r = await run(contract());
  expect(r.passed).toBe(false);
  expect(r.summary).toContain("no changes");
});

test("runs every command and reports each failure with its output", async () => {
  writeFileSync(join(path, "x.ts"), "x\n");
  const r = await run(contract({ commands: { typecheck: bad, lint: ok, test: bad } }));
  expect(r.passed).toBe(false);
  const failed = r.checks.filter((c) => !c.passed).map((c) => c.name);
  expect(failed).toEqual(["typecheck", "test"]);
  const t = r.checks.find((c) => c.name === "test")!;
  expect(t.tail).toContain("2 tests failed");
  expect(readFileSync(t.logPath!, "utf8")).toContain("2 tests failed");
});

test("flags forbidden paths, including at depth and on renames", async () => {
  writeFileSync(join(path, ".env"), "SECRET=1\n");
  writeFileSync(join(path, "src", ".env.local"), "SECRET=2\n");
  const r = await run(contract());
  const check = r.checks.find((c) => c.name === "forbiddenPaths")!;
  expect(check.passed).toBe(false);
  expect(check.detail).toContain(".env (matches .env*)");
  expect(check.detail).toContain("src/.env.local");
});

test("enforces the changed file limit", async () => {
  for (let i = 0; i < 4; i++) writeFileSync(join(path, `f${i}.ts`), "x\n");
  const r = await run(contract({ maxFilesChanged: 3 }));
  expect(r.checks.find((c) => c.name === "maxFilesChanged")).toMatchObject({
    passed: false,
    detail: "4 files changed, limit is 3",
  });
});
