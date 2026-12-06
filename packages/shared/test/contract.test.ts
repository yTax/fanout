import { expect, test } from "bun:test";
import { Config } from "../src/config.ts";
import { resolveContract } from "../src/contract.ts";

const defaults = Config.parse({ contract: { commands: { test: "bun test" } } }).contract;

test("task overrides win field by field, commands merge", () => {
  const c = resolveContract(defaults, {
    commands: { lint: "biome check ." },
    maxCostUsd: 0.25,
    acceptance: ["adds a --json flag"],
  });
  expect(c.commands).toEqual({ test: "bun test", lint: "biome check .", typecheck: null });
  expect(c.maxCostUsd).toBe(0.25);
  expect(c.maxFilesChanged).toBe(defaults.maxFilesChanged);
  expect(c.acceptance).toEqual(["adds a --json flag"]);
});

test("a null command override disables that check", () => {
  expect(resolveContract(defaults, { commands: { test: null } }).commands.test).toBeNull();
});
