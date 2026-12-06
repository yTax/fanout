import { z } from "zod";
import { InteractionMode } from "./task.ts";

const Usd = z.number().nonnegative();

export const WorkerModel = z.strictObject({
  model: z
    .string()
    .regex(/^[^/\s]+\/\S+$/, "expected <provider>/<model-id>")
    .describe("OpenCode model reference, e.g. opencode-go/deepseek-v4.1-flash"),
  variant: z.string().optional().describe("Model variant, e.g. low or high reasoning effort"),
  inputPerMTok: Usd.optional().describe(
    "Fallback USD price per million input tokens, used when OpenCode reports no cost",
  ),
  outputPerMTok: Usd.optional().describe("Fallback USD price per million output tokens"),
});
export type WorkerModel = z.infer<typeof WorkerModel>;

export const ContractCommands = z.strictObject({
  test: z.string().nullable().default(null),
  lint: z.string().nullable().default(null),
  typecheck: z.string().nullable().default(null),
});

export const ContractDefaults = z.strictObject({
  commands: ContractCommands.prefault({}),
  maxFilesChanged: z.int().positive().default(25),
  forbiddenPaths: z.array(z.string()).default([".env*", "**/*.pem", ".github/workflows/**"]),
  maxCostUsd: Usd.default(1),
  maxDurationMin: z.number().positive().default(30),
});

const SupervisorDuty = z.enum(["retries", "questions", "fanout"]);

export const Config = z
  .strictObject({
    $schema: z.string().optional(),
    opencode: z
      .strictObject({
        mode: z.enum(["attach", "spawn", "cli"]).default("spawn"),
        url: z.url().default("http://127.0.0.1:4096").describe("Server URL used in attach mode"),
        port: z.int().min(0).max(65535).default(0).describe("Spawn mode: 0 picks a free port"),
        username: z.string().default("opencode"),
        passwordEnv: z.string().default("OPENCODE_SERVER_PASSWORD"),
        binary: z.string().default("opencode"),
      })
      .prefault({}),
    workers: z
      .strictObject({
        default: z.string().default("deepseek"),
        models: z.record(z.string(), WorkerModel).default({
          deepseek: { model: "opencode-go/deepseek-v4.1-flash" },
          "deepseek-pro": { model: "opencode-go/deepseek-v4-pro" },
          glm: { model: "opencode-go/glm-5.4" },
        }),
        maxConcurrent: z.int().positive().default(3),
      })
      .prefault({}),
    orchestratorPricing: z
      .strictObject({ inputPerMTok: Usd, outputPerMTok: Usd })
      .nullable()
      .default(null)
      .describe("Prices of the orchestrator model, used only for the savings estimate"),
    interaction: z.strictObject({ mode: InteractionMode.default("review_at_end") }).prefault({}),
    supervisor: z
      .strictObject({
        enabled: z.boolean().default(false),
        model: z.string().default("glm"),
        handles: z.array(SupervisorDuty).default(["retries", "questions", "fanout"]),
      })
      .prefault({}),
    escalation: z
      .strictObject({
        maxRetriesPerModel: z.int().min(0).default(2),
        ladder: z.array(z.string()).min(1).default(["deepseek", "glm"]),
      })
      .prefault({}),
    contract: ContractDefaults.prefault({}),
    budget: z.strictObject({ sessionMaxUsd: Usd.default(10) }).prefault({}),
    worktrees: z
      .strictObject({
        dir: z
          .string()
          .nullable()
          .default(null)
          .describe(
            "Where task worktrees go. null keeps them outside the repo, in the user cache directory",
          ),
        branchPrefix: z.string().default("fanout/"),
        onApprove: z.enum(["squash", "merge", "keep-branch"]).default("squash"),
        setup: z
          .array(z.string())
          .default([])
          .describe("Commands run in a fresh worktree before the worker starts, e.g. bun install"),
      })
      .prefault({}),
    sandbox: z
      .strictObject({
        shell: z
          .strictObject({
            deny: z.array(z.string()).default(["git push*", "curl *", "wget *", "rm -rf /*"]),
          })
          .prefault({}),
        network: z.boolean().default(false),
        secretScan: z.boolean().default(true),
      })
      .prefault({}),
    brain: z
      .strictObject({
        enabled: z.boolean().default(true),
        dir: z.string().default(".brain"),
        compactAfterHandoffs: z.int().positive().default(30),
      })
      .prefault({}),
    routing: z
      .strictObject({
        mode: z.enum(["off", "suggest", "auto"]).default("suggest"),
        minSamples: z.int().positive().default(5),
        threshold: z.number().min(0).max(1).default(0.7),
      })
      .prefault({}),
    dashboard: z.strictObject({ enabled: z.boolean().default(true) }).prefault({}),
  })
  .superRefine((cfg, ctx) => {
    const known = new Set(Object.keys(cfg.workers.models));
    const check = (name: string, path: (string | number)[]) => {
      if (!known.has(name)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `unknown worker '${name}'; define it under workers.models`,
        });
      }
    };
    check(cfg.workers.default, ["workers", "default"]);
    cfg.escalation.ladder.forEach((name, i) => {
      check(name, ["escalation", "ladder", i]);
    });
    if (cfg.supervisor.enabled) check(cfg.supervisor.model, ["supervisor", "model"]);
  });

export type Config = z.output<typeof Config>;
export type ConfigInput = z.input<typeof Config>;
