import { z } from "zod";

const Usd = z.number().nonnegative();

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

export const Contract = ContractDefaults.extend({
  acceptance: z
    .array(z.string())
    .default([])
    .describe("Free-text acceptance criteria, given to the worker and shown at review"),
});
export type Contract = z.output<typeof Contract>;

export const ContractOverride = z.strictObject({
  commands: ContractCommands.partial().optional(),
  maxFilesChanged: z.int().positive().optional(),
  forbiddenPaths: z.array(z.string()).optional(),
  maxCostUsd: Usd.optional(),
  maxDurationMin: z.number().positive().optional(),
  acceptance: z.array(z.string()).optional(),
});
export type ContractOverride = z.infer<typeof ContractOverride>;

export function resolveContract(
  defaults: z.output<typeof ContractDefaults>,
  override: ContractOverride = {},
): Contract {
  return {
    commands: { ...defaults.commands, ...override.commands },
    maxFilesChanged: override.maxFilesChanged ?? defaults.maxFilesChanged,
    forbiddenPaths: override.forbiddenPaths ?? defaults.forbiddenPaths,
    maxCostUsd: override.maxCostUsd ?? defaults.maxCostUsd,
    maxDurationMin: override.maxDurationMin ?? defaults.maxDurationMin,
    acceptance: override.acceptance ?? [],
  };
}
