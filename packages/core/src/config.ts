import { homedir } from "node:os";
import { join } from "node:path";
import { Config } from "@fanout/shared";
import type { z } from "zod";

export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface ConfigLocations {
  projectRoot: string;
  env?: Record<string, string | undefined>;
  home?: string;
}

export function globalConfigPath(env: Record<string, string | undefined>, home: string): string {
  const base = env.XDG_CONFIG_HOME || join(home, ".config");
  return join(base, "fanout", "config.json");
}

export function projectConfigPath(projectRoot: string): string {
  return join(projectRoot, ".fanout", "config.json");
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

function isPlainObject(v: unknown): v is Record<string, Json> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function deepMerge(base: Json, override: Json): Json {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out: Record<string, Json> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    const prev = out[k];
    out[k] = prev === undefined ? v : deepMerge(prev, v);
  }
  return out;
}

async function readJson(path: string): Promise<Json | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  const text = await file.text();
  try {
    return JSON.parse(text) as Json;
  } catch (err) {
    throw new ConfigError(`${path}: invalid JSON (${(err as Error).message})`);
  }
}

function formatIssues(issues: z.core.$ZodIssue[], sources: string[]): string {
  const lines = issues.map((i) => {
    const path = i.path.length ? i.path.join(".") : "(root)";
    return `  ${path}: ${i.message}`;
  });
  const from = sources.length ? sources.join(", ") : "defaults";
  return `invalid fanout config (from ${from}):\n${lines.join("\n")}`;
}

export interface LoadedConfig {
  config: Config;
  sources: string[];
}

export async function loadConfig(loc: ConfigLocations): Promise<LoadedConfig> {
  const env = loc.env ?? process.env;
  const home = loc.home ?? homedir();
  const paths = [globalConfigPath(env, home), projectConfigPath(loc.projectRoot)];

  let merged: Json = {};
  const sources: string[] = [];
  for (const path of paths) {
    const value = await readJson(path);
    if (value === undefined) continue;
    if (!isPlainObject(value)) throw new ConfigError(`${path}: expected a JSON object`);
    merged = deepMerge(merged, value);
    sources.push(path);
  }

  const parsed = Config.safeParse(merged);
  if (!parsed.success) throw new ConfigError(formatIssues(parsed.error.issues, sources));
  return { config: parsed.data, sources };
}
