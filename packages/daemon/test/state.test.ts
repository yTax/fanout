import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "@fanout/core";
import {
  AlreadyRunningError,
  acquireLock,
  ensureStateDir,
  readDaemonInfo,
  removeDaemonInfo,
  writeDaemonInfo,
} from "../src/state.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fanout-state-"));
  ensureStateDir(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("the state dir ignores everything but the project config", async () => {
  expect(readFileSync(join(root, ".fanout", ".gitignore"), "utf8")).toBe("*\n!config.json\n");
  await git(root, ["init", "-q"]);
  writeFileSync(join(root, ".fanout", "config.json"), "{}");
  writeFileSync(join(root, ".fanout", "state.db"), "");
  const status = await git(root, ["status", "--porcelain", "--untracked-files=all"]);
  expect(status.trim()).toBe("?? .fanout/config.json");
});

test("daemon info round-trips and is only removed by its owner", () => {
  const info = {
    pid: process.pid,
    url: "http://127.0.0.1:1",
    token: "x",
    projectRoot: root,
    version: "0.1.0",
    startedAt: 1,
  };
  writeDaemonInfo(root, info);
  expect(readDaemonInfo(root)).toEqual(info);
  removeDaemonInfo(root, process.pid + 1);
  expect(readDaemonInfo(root)).toEqual(info);
  removeDaemonInfo(root, process.pid);
  expect(readDaemonInfo(root)).toBeNull();
});

test("the lock admits one daemon and is released", () => {
  const release = acquireLock(root);
  const lockPath = join(root, ".fanout", "daemon.lock");
  expect(readFileSync(lockPath, "utf8")).toBe(String(process.pid));
  release();
  expect(existsSync(lockPath)).toBe(false);
});

test("a lock held by a live process blocks a second daemon", () => {
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
  try {
    writeFileSync(join(root, ".fanout", "daemon.lock"), String(child.pid));
    expect(() => acquireLock(root)).toThrow(AlreadyRunningError);
  } finally {
    child.kill();
  }
});

test("a stale lock from a dead process is taken over", async () => {
  const child = Bun.spawn([process.execPath, "-e", "0"]);
  await child.exited;
  writeFileSync(join(root, ".fanout", "daemon.lock"), String(child.pid));
  const release = acquireLock(root);
  release();
});
