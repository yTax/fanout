import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliBackend } from "../src/opencode/cli-backend.ts";
import { parseModelRef, type WorkerEvent } from "../src/opencode/types.ts";

const command = [process.execPath, join(import.meta.dir, "fake-opencode-cli.ts")];
let dir: string;
let events: WorkerEvent[];

function backend(behavior: string) {
  const b = new CliBackend({ command, env: { FAKE_OC_CLI: behavior } });
  b.subscribe((e) => events.push(e));
  return b;
}

async function ended(sessionId: string): Promise<WorkerEvent> {
  for (let i = 0; i < 500; i++) {
    const e = events.find((x) => x.type === "execution.ended" && x.sessionId === sessionId);
    if (e) return e;
    await Bun.sleep(10);
  }
  throw new Error("timed out");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fanout-cli-"));
  events = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const model = parseModelRef("opencode-go/deepseek-v4.1-flash");

test("runs a prompt and sums usage across steps", async () => {
  const b = backend("succeed");
  await b.start();
  expect(await b.version()).toBe("2.4.2");
  const s = await b.createSession({ directory: dir, model, title: "t" });
  await b.prompt(s.id, dir, "make cli.txt");
  expect(await ended(s.id)).toMatchObject({ outcome: "succeeded" });
  expect(readFileSync(join(dir, "cli.txt"), "utf8")).toBe(`${"make cli.txt".length}\n`);

  const info = await b.getSession(s.id);
  expect(info?.costUsd).toBeCloseTo(0.0015);
  expect(info?.tokens).toEqual({
    input: 4349,
    output: 92,
    reasoning: 0,
    cacheRead: 9728,
    cacheWrite: 0,
  });
  expect(await b.lastAssistantText(s.id)).toBe("DONE");
  expect(events.find((e) => e.type === "tool")).toMatchObject({ name: "write" });
});

test("passes long prompts as an attached file", async () => {
  const b = backend("succeed");
  const s = await b.createSession({ directory: dir, model, title: "t" });
  await b.prompt(s.id, dir, "x".repeat(10_000));
  await ended(s.id);
  const lastArgLength = Number(readFileSync(join(dir, "cli.txt"), "utf8"));
  expect(lastArgLength).toBeLessThan(200);
});

test("reports errors from the json stream", async () => {
  const b = backend("fail");
  const s = await b.createSession({ directory: dir, model, title: "t" });
  await b.prompt(s.id, dir, "x");
  expect(await ended(s.id)).toMatchObject({
    outcome: "failed",
    error: "Free usage limit reached.",
  });
});

test("interrupt kills the run", async () => {
  const b = backend("hang");
  const s = await b.createSession({ directory: dir, model, title: "t" });
  await b.prompt(s.id, dir, "x");
  await Bun.sleep(300);
  await b.interrupt(s.id);
  expect(await ended(s.id)).toMatchObject({ outcome: "interrupted" });
  expect((await b.getSession(s.id))?.busy).toBe(false);
});

test("lists models from `opencode models`", async () => {
  const refs = (await backend("succeed").listModels()).map((m) => m.ref);
  expect(refs).toEqual(["opencode-go/deepseek-v4.1-flash", "opencode-go/glm-5.4"]);
});

test("has no questions or permission rules", async () => {
  const b = backend("succeed");
  expect(b.capabilities).toEqual({ events: true, questions: false, permissions: false });
  expect(await b.pendingQuestions()).toEqual([]);
});
