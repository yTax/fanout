import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runShell } from "../src/shell.ts";

const dir = mkdtempSync(join(tmpdir(), "fanout-shell-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const bun = JSON.stringify(process.execPath);

test("captures exit code, tail and a full log", async () => {
  const r = await runShell({
    command: `${bun} -e "for (let i = 0; i < 100; i++) console.log('line ' + i); console.error('oops'); process.exit(3)"`,
    cwd: dir,
    timeoutMs: 30_000,
    logPath: join(dir, "logs", "test.log"),
    tailLines: 5,
  });
  expect(r.exitCode).toBe(3);
  expect(r.timedOut).toBe(false);
  expect(r.tail.split("\n")).toHaveLength(5);
  const log = readFileSync(join(dir, "logs", "test.log"), "utf8");
  expect(log).toContain("oops");
  expect(log).toContain("line 0");
  expect(log).toContain("line 99");
  expect(log).toContain("[fanout] exit code 3");
});

test("runs in the given directory through the platform shell", async () => {
  const r = await runShell({
    command: `${bun} -e "console.log(process.cwd())" && echo second`,
    cwd: dir,
    timeoutMs: 30_000,
  });
  expect(r.exitCode).toBe(0);
  expect(r.tail.toLowerCase()).toContain(dir.toLowerCase().split(/[\\/]/).at(-1)!);
  expect(r.tail).toContain("second");
});

test("kills the whole process tree on timeout", async () => {
  const started = Date.now();
  const r = await runShell({
    command: `${bun} -e "setInterval(() => {}, 1000)"`,
    cwd: dir,
    timeoutMs: 500,
  });
  expect(r.timedOut).toBe(true);
  expect(r.exitCode).toBeNull();
  expect(Date.now() - started).toBeLessThan(10_000);
});

test("reports a missing command as a failure, not a crash", async () => {
  const r = await runShell({
    command: "definitely-not-a-command-xyz",
    cwd: dir,
    timeoutMs: 30_000,
  });
  expect(r.exitCode).not.toBe(0);
});
