import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, deepMerge, loadConfig } from "../src/config.ts";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "fanout-cfg-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

describe("deepMerge", () => {
  test("merges objects recursively and replaces arrays", () => {
    expect(deepMerge({ a: { b: 1, c: [1, 2] }, d: 1 }, { a: { c: [3] }, e: 2 })).toEqual({
      a: { b: 1, c: [3] },
      d: 1,
      e: 2,
    });
  });

  test("null in the override replaces the base value", () => {
    expect(deepMerge({ a: { b: 1 } }, { a: null })).toEqual({ a: null });
  });
});

describe("loadConfig", () => {
  test("uses defaults when no file exists", async () => {
    const home = tempDir();
    const project = tempDir();
    const { config, sources } = await loadConfig({ projectRoot: project, home, env: {} });
    expect(sources).toEqual([]);
    expect(config.workers.maxConcurrent).toBe(3);
  });

  test("project config overrides global config", async () => {
    const home = tempDir();
    const project = tempDir();
    writeJson(join(home, ".config", "fanout", "config.json"), {
      workers: { maxConcurrent: 5 },
      budget: { sessionMaxUsd: 2 },
    });
    writeJson(join(project, ".fanout", "config.json"), { workers: { maxConcurrent: 1 } });
    const { config, sources } = await loadConfig({ projectRoot: project, home, env: {} });
    expect(config.workers.maxConcurrent).toBe(1);
    expect(config.budget.sessionMaxUsd).toBe(2);
    expect(sources).toHaveLength(2);
  });

  test("honors XDG_CONFIG_HOME", async () => {
    const xdg = tempDir();
    const project = tempDir();
    writeJson(join(xdg, "fanout", "config.json"), { routing: { mode: "off" } });
    const { config } = await loadConfig({
      projectRoot: project,
      home: tempDir(),
      env: { XDG_CONFIG_HOME: xdg },
    });
    expect(config.routing.mode).toBe("off");
  });

  test("reports invalid JSON with the file path", async () => {
    const project = tempDir();
    const path = join(project, ".fanout", "config.json");
    writeJson(path, "{ nope");
    const err = await loadConfig({ projectRoot: project, home: tempDir(), env: {} }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(ConfigError);
    expect(err.message).toContain(path);
  });

  test("reports schema errors with the key path", async () => {
    const project = tempDir();
    writeJson(join(project, ".fanout", "config.json"), { contract: { maxFilesChanged: -1 } });
    const err = await loadConfig({ projectRoot: project, home: tempDir(), env: {} }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(ConfigError);
    expect(err.message).toContain("contract.maxFilesChanged");
  });
});
