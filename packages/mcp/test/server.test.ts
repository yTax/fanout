import { afterEach, beforeEach, expect, test } from "bun:test";
import { DaemonClient, startDaemonServer } from "@fanout/daemon";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "bun";
import { scripts } from "../../core/test/fake-opencode.ts";
import { createHarness, type Harness } from "../../core/test/helpers/harness.ts";
import { createMcpServer } from "../src/server.ts";

let h: Harness;
let daemon: Server<undefined>;
let mcp: Client;
let connects = 0;

beforeEach(async () => {
  h = await createHarness();
  daemon = startDaemonServer({
    engine: h.engine,
    store: h.store,
    token: "tok",
    health: () => ({ ok: true }),
    onShutdown: () => {},
  });
  connects = 0;
  const server = createMcpServer({
    version: "test",
    connect: async () => {
      connects++;
      return new DaemonClient(`http://127.0.0.1:${daemon.port}`, "tok");
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(b);
});
afterEach(async () => {
  await mcp.close();
  await daemon.stop(true);
  await h.cleanup();
});

async function call(name: string, args: Record<string, unknown>) {
  const r = await mcp.callTool({ name, arguments: args });
  const content = r.content as { type: string; text: string }[];
  return { isError: Boolean(r.isError), text: content.map((c) => c.text).join("\n") };
}

test("lists the tools with input schemas", async () => {
  const { tools } = await mcp.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual([
    "answer_task",
    "cancel_task",
    "dispatch_task",
    "dispatch_tasks",
    "review_task",
    "task_result",
    "task_status",
    "usage_report",
    "wait_tasks",
  ]);
  const dispatch = tools.find((t) => t.name === "dispatch_task")!;
  expect(dispatch.inputSchema.required).toEqual(["title", "brief"]);
  expect(mcp.getInstructions()).toContain("wait_tasks");
});

test("dispatch, wait, read the result and approve", async () => {
  const d = await call("dispatch_task", { title: "Add done file", brief: "Create done.txt." });
  expect(d.isError).toBe(false);
  const { id } = JSON.parse(d.text);

  const w = await call("wait_tasks", { ids: [id], timeoutSeconds: 20 });
  expect(JSON.parse(w.text)[0]).toMatchObject({ id, status: "awaiting_review" });

  const r = await call("task_result", { id });
  expect(r.text).toContain("Verification: passed");
  expect(r.text).toContain("added done.txt (+1 -0)");
  expect(r.text).toContain("Worker summary:\nDONE");
  expect(r.text).toContain("+done");

  const a = await call("review_task", { id, action: "approve" });
  expect(JSON.parse(a.text)).toMatchObject({ status: "merged" });
  expect(connects).toBe(1);
});

test("errors come back as tool errors the model can read", async () => {
  const missing = await call("task_status", { id: "nope" });
  expect(missing).toEqual({ isError: true, text: "fanout: no task with id nope" });

  const badWorker = await call("dispatch_task", { title: "x", brief: "y", model: "gpt-9" });
  expect(badWorker.isError).toBe(true);
  expect(badWorker.text).toContain("unknown worker 'gpt-9'");

  h.fake.enqueue(scripts.hang());
  const { id } = JSON.parse((await call("dispatch_task", { title: "x", brief: "y" })).text);
  const revise = await call("review_task", { id, action: "revise" });
  expect(revise).toEqual({ isError: true, text: "revise needs feedback" });
  expect(JSON.parse((await call("cancel_task", { id })).text).status).toBe("cancelled");
});

test("wait reports a timeout in words", async () => {
  h.fake.enqueue(scripts.hang());
  const { id } = JSON.parse((await call("dispatch_task", { title: "x", brief: "y" })).text);
  const w = await call("wait_tasks", { ids: [id], timeoutSeconds: 0 });
  expect(w.text).toContain("No task needed attention within 0s");
  await call("cancel_task", { id });
});

test("a replaced daemon is picked up within the same call", async () => {
  await call("task_status", {});
  await daemon.stop(true);
  daemon = startDaemonServer({
    engine: h.engine,
    store: h.store,
    token: "tok",
    health: () => ({ ok: true }),
    onShutdown: () => {},
  });
  const r = await call("task_status", {});
  expect(r.isError).toBe(false);
  expect(connects).toBe(2);
});

test("retries once, then reports that no daemon can be reached", async () => {
  await call("task_status", {});
  await daemon.stop(true);
  const r = await call("task_status", {});
  expect(r.isError).toBe(true);
  expect(connects).toBe(2);
});

test("routes calls to the project a task was dispatched in", async () => {
  const other = await createHarness();
  const otherDaemon = startDaemonServer({
    engine: other.engine,
    store: other.store,
    token: "tok",
    health: () => ({ ok: true }),
    onShutdown: () => {},
  });
  const asked: (string | undefined)[] = [];
  const server = createMcpServer({
    version: "test",
    connect: async (project) => {
      asked.push(project);
      const port = project === "other" ? otherDaemon.port : daemon.port;
      return new DaemonClient(`http://127.0.0.1:${port}`, "tok");
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const multi = new Client({ name: "multi", version: "0" });
  await multi.connect(b);
  const callIn = async (name: string, args: Record<string, unknown>) => {
    const r = await multi.callTool({ name, arguments: args });
    return (r.content as { text: string }[]).map((c) => c.text).join("\n");
  };
  try {
    const { id } = JSON.parse(
      await callIn("dispatch_task", { title: "x", brief: "y", project: "other" }),
    );
    expect(other.store.getTask(id)).not.toBeNull();
    expect(h.store.getTask(id)).toBeNull();
    // Follow-up calls find the task's project from its id.
    const ready = JSON.parse(await callIn("wait_tasks", { ids: [id], timeoutSeconds: 20 }));
    expect(ready[0].status).toBe("awaiting_review");
    expect(await callIn("task_result", { id })).toContain("done.txt");
    expect(JSON.parse(await callIn("task_status", {}))).toEqual([]);
    expect(asked).toEqual(["other", undefined]);
  } finally {
    await multi.close();
    await otherDaemon.stop(true);
    await other.cleanup();
  }
});

test("usage_report sums what the workers cost", async () => {
  const d = await call("dispatch_task", { title: "Add done file", brief: "Create done.txt." });
  const id = d.text.match(/"id": "([a-z0-9]+)"/)![1]!;
  await h.waitForStatus(id, "awaiting_review");
  const r = await call("usage_report", {});
  expect(r.isError).toBe(false);
  expect(r.text).toContain("over 1 task, 1 attempt.");
  expect(r.text).toContain("Session budget: $10.00");
  expect(r.text).toContain(`- ${id} Add done file (awaiting_review, deepseek, 1 attempt): $0.0020`);
});

test("answer_task replies to a worker's question", async () => {
  h.fake.enqueue(
    (ctx) => ctx.reply("<<QUESTION>>\nquestion: Which name?\noptions: a | b\n<<END>>"),
    scripts.succeed(),
  );
  const d = await call("dispatch_task", {
    title: "Add done file",
    brief: "Create done.txt.",
    mode: "ask_when_unsure",
  });
  const id = JSON.parse(d.text).id as string;
  await h.waitForStatus(id, "needs_input");
  const status = JSON.parse((await call("task_status", { id })).text);
  expect(status).toMatchObject({
    status: "needs_input",
    question: "Which name?",
    options: ["a", "b"],
    next: "answer_task with an answer",
  });
  expect(status.formId).toBeUndefined();

  const r = await call("answer_task", { id, answer: "a" });
  expect(r.isError).toBe(false);
  await h.waitForStatus(id, "awaiting_review");
  const again = await call("answer_task", { id, answer: "a" });
  expect(again.isError).toBe(true);
  expect(again.text).toContain("not waiting for an answer");
});
