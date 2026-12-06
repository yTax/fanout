import type { Config } from "@fanout/shared";
import { HttpBackend } from "./backend.ts";
import { CliBackend } from "./cli-backend.ts";
import type { WorkerBackend } from "./types.ts";

export function createBackend(
  config: Config["opencode"],
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): WorkerBackend {
  const command = [config.binary];
  switch (config.mode) {
    case "cli":
      return new CliBackend({ command });
    case "attach":
      return new HttpBackend({
        mode: "attach",
        url: config.url,
        username: config.username,
        passwordEnv: config.passwordEnv,
        cwd,
        env,
      });
    case "spawn":
      return new HttpBackend({
        mode: "spawn",
        command,
        port: config.port,
        username: config.username,
        passwordEnv: config.passwordEnv,
        cwd,
        env,
      });
  }
}

export {
  checkOpenCodeVersion,
  HttpBackend,
  SUPPORTED_OPENCODE,
  TESTED_OPENCODE,
} from "./backend.ts";
export { CliBackend } from "./cli-backend.ts";
export { mapEvent, OpenCodeClient, OpenCodeError } from "./client.ts";
export { killTree, ServerStartError, spawnServer } from "./server.ts";
export * from "./types.ts";
