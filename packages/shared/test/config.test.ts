import { describe, expect, test } from "bun:test";
import { Config } from "../src/config.ts";

describe("Config", () => {
  test("an empty object yields the full default config", () => {
    const cfg = Config.parse({});
    expect(cfg.opencode.mode).toBe("spawn");
    expect(cfg.workers.default).toBe("deepseek");
    expect(cfg.workers.models.deepseek?.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(cfg.contract.commands).toEqual({ test: null, lint: null, typecheck: null });
    expect(cfg.contract.maxFilesChanged).toBe(25);
    expect(cfg.worktrees.dir).toBeNull();
    expect(cfg.interaction.mode).toBe("review_at_end");
    expect(cfg.orchestratorPricing).toBeNull();
  });

  test("rejects unknown keys so typos surface", () => {
    const r = Config.safeParse({ workers: { maxConcurent: 4 } });
    expect(r.success).toBe(false);
  });

  test("rejects ladder entries that are not defined workers", () => {
    const r = Config.safeParse({ escalation: { ladder: ["deepseek", "gpt-9"] } });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(["escalation", "ladder", 1]);
  });

  test("validates model references", () => {
    const r = Config.safeParse({ workers: { models: { x: { model: "no-provider" } } } });
    expect(r.success).toBe(false);
  });

  test("accepts a $schema key", () => {
    expect(Config.safeParse({ $schema: "./config.schema.json" }).success).toBe(true);
  });
});
