import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "@fanout/core";
import { isProcessAlive, readDaemonInfo } from "@fanout/daemon";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FakeOpenCode } from "../../core/test/fake-opencode.ts";
import { createTestRepo, type TestRepo } from "../../core/test/helpers/repo.ts";

// The whole chain as an orchestrator sees it: an MCP client spawns `fanout mcp`, which starts a
// detached daemon, which drives a (fake) OpenCode server.

const MAIN = join(import.meta.dir, "..", "src", "main.ts");
const env = { ...process.env, FAKE_OC_PASSWORD: "pw" } as Record<string, string>;

let repo: TestRepo;
let fake: FakeOpenCode;
let scratch: string;

async function cli(...args: string[]) {
  const proc = Bun.spawn([process.execPath, MAIN, ...args], {
    cwd: repo.root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

beforeAll(async () => {
  repo = await createTestRepo();
  fake = new FakeOpenCode({ password: "pw" }).start();
  scratch = mkdtempSync(join(tmpdir(), "fanout-cli-"));
  mkdirSync(join(repo.root, ".fanout"));
  writeFileSync(
    join(repo.root, ".fanout", "config.json"),
    JSON.stringify({
      opencode: { mode: "attach", url: fake.url, passwordEnv: "FAKE_OC_PASSWORD" },
      worktrees: { dir: join(scratch, "worktrees") },
    }),
  );
});

afterAll(async () => {
  const info = readDaemonInfo(repo.root);
  if (info && isProcessAlive(info.pid)) process.kill(info.pid);
  await fake.stop();
  for (let i = 0; i < 20; i++) {
    try {
      repo.cleanup();
      break;
    } catch {
      await Bun.sleep(250);
    }
  }
  rmSync(scratch, { recursive: true, force: true });
});

test("mcp starts the daemon, runs a task to merge, and the daemon stops", async () => {
  expect((await cli("daemon", "status")).code).toBe(1);

  // Hosts often start MCP servers outside the repo; the project argument points at it.
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN, "mcp"],
    cwd: scratch,
    env,
    stderr: "pipe",
  });
  const mcp = new Client({ name: "e2e", version: "0" });
  await mcp.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await mcp.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[]).map((c) => c.text).join("\n");
    if (r.isError) throw new Error(text);
    return text;
  };

  try {
    const outside = await call("task_status", {}).catch((e: Error) => e);
    expect(String(outside)).toContain("not inside a git repository. Pass project");
    const { id } = JSON.parse(
      await call("dispatch_task", {
        title: "Add done file",
        brief: "Create done.txt.",
        project: repo.root,
      }),
    );
    const info = readDaemonInfo(repo.root);
    expect(info && isProcessAlive(info.pid)).toBe(true);

    const ready = JSON.parse(await call("wait_tasks", { ids: [id], timeoutSeconds: 60 }));
    expect(ready[0].status).toBe("awaiting_review");
    expect(await call("task_result", { id })).toContain("added done.txt");
    expect(JSON.parse(await call("review_task", { id, action: "approve" })).status).toBe("merged");
  } finally {
    await mcp.close();
  }
  expect(await git(repo.root, ["show", "main:done.txt"])).toBe("done\n");

  // The daemon outlives the MCP process, so another session can pick up the same tasks.
  const status = await cli("status");
  expect(status.stdout).toContain("merged");
  expect(status.stdout).toContain("Add done file");
  const daemonStatus = await cli("daemon", "status");
  expect(daemonStatus.code).toBe(0);
  expect(daemonStatus.stdout).toContain("opencode   attach");

  const pid = readDaemonInfo(repo.root)!.pid;
  const stop = await cli("daemon", "stop");
  expect(stop.stdout).toContain(`Stopped the fanout daemon (pid ${pid})`);
  expect(isProcessAlive(pid)).toBe(false);
  expect(existsSync(join(repo.root, ".fanout", "daemon.json"))).toBe(false);
  expect(existsSync(join(repo.root, ".fanout", "daemon.lock"))).toBe(false);
}, 120_000);
