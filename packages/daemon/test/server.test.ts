import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { scripts } from "../../core/test/fake-opencode.ts";
import { createHarness, type Harness } from "../../core/test/helpers/harness.ts";
import { DaemonClient, DaemonRequestError } from "../src/client.ts";
import { startDaemonServer } from "../src/server.ts";

let h: Harness;
let server: Server<undefined>;
let client: DaemonClient;
let shutdowns = 0;
const TOKEN = "t0ken";

beforeEach(async () => {
  h = await createHarness();
  shutdowns = 0;
  server = startDaemonServer({
    engine: h.engine,
    store: h.store,
    token: TOKEN,
    health: () => ({ ok: true, projectRoot: h.repo.root, pid: process.pid, version: "test" }),
    onShutdown: () => {
      shutdowns++;
    },
  });
  client = new DaemonClient(`http://127.0.0.1:${server.port}`, TOKEN);
});
afterEach(async () => {
  await server.stop(true);
  await h.cleanup();
});

const brief = { title: "Add done file", brief: "Create done.txt." };

describe("daemon http api", () => {
  test("rejects requests without the token", async () => {
    const res = await fetch(`${client.url}/tasks`);
    expect(res.status).toBe(401);
    const wrong = new DaemonClient(client.url, "nope");
    await expect(wrong.list()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  test("dispatch, wait, result and approve over http", async () => {
    const task = await client.dispatch(brief);
    const ready = await client.wait({ ids: [task.id], timeoutMs: 20_000 });
    expect(ready[0]?.status).toBe("awaiting_review");
    const result = await client.result(task.id);
    expect(result.files.map((f) => f.path)).toEqual(["done.txt"]);
    const merged = await client.review(task.id, { action: "approve", commitMessage: "feat: done" });
    expect(merged.status).toBe("merged");
    expect((await client.list()).map((t) => t.id)).toEqual([task.id]);
    expect(await client.list({ active: true })).toEqual([]);
  });

  test("batch dispatch validates every task before creating any", async () => {
    await expect(client.dispatchMany([brief, { title: "" } as never])).rejects.toMatchObject({
      status: 400,
    });
    expect(await client.list()).toEqual([]);
    const tasks = await client.dispatchMany([brief, { ...brief, title: "second" }]);
    expect(tasks).toHaveLength(2);
  });

  test("maps engine errors to status codes", async () => {
    await expect(client.get("missing")).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(client.dispatch({ ...brief, model: "gpt-9" })).rejects.toMatchObject({
      status: 400,
      code: "invalid",
    });
    h.fake.enqueue(scripts.hang());
    const t = await client.dispatch(brief);
    await h.waitForStatus(t.id, "running");
    const err = await client.review(t.id, { action: "approve" }).catch((e) => e);
    expect(err).toBeInstanceOf(DaemonRequestError);
    expect(err.status).toBe(409);
    await client.cancel(t.id);
  });

  test("shutdown is acknowledged and handed to the daemon", async () => {
    await client.shutdown();
    await Bun.sleep(50);
    expect(shutdowns).toBe(1);
  });
});

describe("event stream", () => {
  async function readEvents(url: string, until: (types: string[]) => boolean) {
    const ctrl = new AbortController();
    const res = await fetch(url, { signal: ctrl.signal });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const events: { seq: number; type: string; taskId: string | null }[] = [];
    let buf = "";
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !until(events.map((e) => e.type))) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = block.split("\n").find((l) => l.startsWith("data: "));
        if (data) events.push(JSON.parse(data.slice(6)));
      }
    }
    ctrl.abort();
    return events;
  }

  test("replays past events, then streams new ones in order", async () => {
    const t = await client.dispatch(brief);
    await h.waitForStatus(t.id, "awaiting_review");
    const done = (types: string[]) =>
      types.includes("task.status") && types.filter((x) => x === "task.status").length >= 6;
    const reading = readEvents(`${client.url}/events?token=${TOKEN}`, done);
    await Bun.sleep(100);
    await client.review(t.id, { action: "approve" });
    const events = await reading;
    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(events[0]?.type).toBe("task.created");
    expect(events.at(-1)?.type).toBe("task.status");
  });

  test("filters by task and resumes after a sequence number", async () => {
    const a = await client.dispatch(brief);
    const b = await client.dispatch({ ...brief, title: "other" });
    await h.waitForStatus(a.id, "awaiting_review");
    await h.waitForStatus(b.id, "awaiting_review");
    const all = h.store.events({ taskId: a.id });
    const after = all[2]!.seq;
    const events = await readEvents(
      `${client.url}/events?token=${TOKEN}&task=${a.id}&after=${after}`,
      (types) => types.length >= all.length - 3,
    );
    expect(events.every((e) => e.taskId === a.id && e.seq > after)).toBe(true);
    expect(events.map((e) => e.seq)).toEqual(all.slice(3).map((e) => e.seq));
  });
});
