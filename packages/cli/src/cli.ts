import { resolve } from "node:path";
import { canonicalPath, formatUsageReport, formatUsd, repoRoot } from "@fanout/core";
import {
  AlreadyRunningError,
  connectDaemon,
  DAEMON_VERSION,
  ensureDaemon,
  isProcessAlive,
  readDaemonInfo,
  runDaemon,
} from "@fanout/daemon";
import { serveStdio } from "@fanout/mcp";
import type { TaskView } from "@fanout/shared";
import pkg from "../package.json" with { type: "json" };

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

export interface Context {
  cwd: string;
  /** Command that runs this CLI, used to start the daemon in the background. */
  self: string[];
  env: Record<string, string | undefined>;
}

export const version: string = pkg.version;

const HELP = `fanout ${version}
Delegate coding tasks from an orchestrator model to OpenCode workers.

Usage: fanout <command> [options]

Commands:
  status            List the tasks of the project's daemon
  usage             Show what the workers cost, this session and in total
  mcp               Serve the MCP tools over stdio (starts the daemon when needed)
  daemon start      Start the daemon for this project in the background
  daemon stop       Stop it
  daemon status     Show whether it runs, and where
  daemon run        Run it in the foreground

Options:
  -h, --help       Show this help
  -v, --version    Show the version
`;

function defaultContext(): Context {
  return {
    cwd: process.cwd(),
    self: [process.execPath, ...(process.argv[1] ? [process.argv[1]] : [])],
    env: process.env,
  };
}

function age(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

export function formatTasks(tasks: TaskView[], now = Date.now()): string[] {
  if (!tasks.length) return ["No tasks."];
  const rows = tasks.map((t) => [
    t.id,
    t.status,
    t.model,
    `${formatUsd(t.costUsd)}${t.costEstimated ? " est." : ""}`,
    age(now - t.updatedAt),
    t.title,
  ]);
  const header = ["ID", "STATUS", "WORKER", "COST", "AGE", "TITLE"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const fmt = (r: string[]) =>
    r
      .map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
  return [fmt(header), ...rows.map(fmt)];
}

async function connectProject(project: string | undefined, ctx: Context) {
  const dir = project ? resolve(ctx.cwd, project) : ctx.cwd;
  try {
    await repoRoot(dir);
  } catch {
    throw new Error(
      project
        ? `${dir} is not inside a git repository.`
        : `this MCP server runs in ${dir}, which is not inside a git repository. Pass project: the path of the repo to work on.`,
    );
  }
  return ensureDaemon({ cwd: dir, command: ctx.self, env: ctx.env });
}

async function project(ctx: Context): Promise<string> {
  return canonicalPath(await repoRoot(ctx.cwd));
}

async function daemonCommand(sub: string | undefined, io: Io, ctx: Context): Promise<number> {
  switch (sub) {
    case "run": {
      let daemon: Awaited<ReturnType<typeof runDaemon>>;
      try {
        daemon = await runDaemon({
          cwd: ctx.cwd,
          env: ctx.env,
          log: (line) => io.out(`[${new Date().toISOString()}] ${line}`),
        });
      } catch (err) {
        if (err instanceof AlreadyRunningError) {
          io.err(`fanout: ${err.message}`);
          return 1;
        }
        throw err;
      }
      const stop = () => void daemon.shutdown();
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      await daemon.closed;
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      return 0;
    }
    case "start": {
      const client = await ensureDaemon({ cwd: ctx.cwd, command: ctx.self, env: ctx.env });
      const health = await client.health();
      io.out(`fanout daemon running (pid ${health.pid}) at ${client.url}`);
      return 0;
    }
    case "stop": {
      const root = await project(ctx);
      const client = await connectDaemon(root);
      if (!client) {
        io.out("No fanout daemon is running for this project.");
        return 0;
      }
      const pid = (await client.health()).pid;
      await client.shutdown();
      const deadline = Date.now() + 15_000;
      while (isProcessAlive(pid) && Date.now() < deadline) await Bun.sleep(100);
      if (isProcessAlive(pid)) {
        io.err(`fanout: the daemon (pid ${pid}) did not stop within 15s`);
        return 1;
      }
      io.out(`Stopped the fanout daemon (pid ${pid}).`);
      return 0;
    }
    case "status": {
      const root = await project(ctx);
      const client = await connectDaemon(root);
      if (!client) {
        const stale = readDaemonInfo(root);
        io.out(
          stale
            ? `Not running (stale daemon.json for pid ${stale.pid}).`
            : "Not running for this project.",
        );
        return 1;
      }
      const h = await client.health();
      const oc = h.opencode as { mode: string; url: string | null } | undefined;
      io.out(`Running, pid ${h.pid}, version ${h.version}`);
      io.out(`  api        ${client.url}`);
      io.out(`  project    ${h.projectRoot}`);
      if (oc) io.out(`  opencode   ${oc.mode}${oc.url ? ` ${oc.url}` : ""}`);
      if (typeof h.worktreeDir === "string") io.out(`  worktrees  ${h.worktreeDir}`);
      return 0;
    }
    default:
      io.err("Usage: fanout daemon <start|stop|status|run>");
      return 2;
  }
}

export async function run(
  argv: readonly string[],
  io: Io,
  ctx: Context = defaultContext(),
): Promise<number> {
  const [first, ...rest] = argv;

  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    io.out(HELP);
    return 0;
  }
  if (first === "-v" || first === "--version") {
    io.out(version);
    return 0;
  }

  try {
    switch (first) {
      case "daemon":
        return await daemonCommand(rest[0], io, ctx);
      case "mcp":
        // stdout carries the MCP protocol, so nothing else may be written to it.
        await serveStdio({
          version: DAEMON_VERSION,
          connect: (project) => connectProject(project, ctx),
        });
        return 0;
      case "status": {
        const client = await connectDaemon(await project(ctx));
        if (!client) {
          io.out("No fanout daemon is running for this project.");
          return 0;
        }
        for (const line of formatTasks(await client.list({ active: rest.includes("--active") }))) {
          io.out(line);
        }
        return 0;
      }
      case "usage": {
        const client = await connectDaemon(await project(ctx));
        if (!client) {
          io.out("No fanout daemon is running for this project.");
          return 0;
        }
        io.out(formatUsageReport(await client.usage()));
        return 0;
      }
    }
  } catch (err) {
    io.err(`fanout: ${(err as Error).message}`);
    return 1;
  }

  io.err(`fanout: unknown command '${first}'. Run 'fanout --help' for usage.`);
  return 2;
}
