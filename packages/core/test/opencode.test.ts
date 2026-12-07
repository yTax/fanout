import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOpenCodeVersion, HttpBackend } from "../src/opencode/backend.ts";
import { mapEvent, OpenCodeError, sseData } from "../src/opencode/client.ts";
import { parseModelRef, type WorkerEvent } from "../src/opencode/types.ts";
import { FakeOpenCode, scripts } from "./fake-opencode.ts";

const PASSWORD = "test-password";

let fake: FakeOpenCode;
let backend: HttpBackend;
let events: WorkerEvent[];
let dir: string;

function makeBackend(env: Record<string, string> = { OC_PW: PASSWORD }) {
  return new HttpBackend({
    mode: "attach",
    url: fake.url,
    username: "opencode",
    passwordEnv: "OC_PW",
    cwd: dir,
    env,
    reconnect: { minMs: 20, maxMs: 50 },
  });
}

async function waitFor(pred: (e: WorkerEvent) => boolean, timeoutMs = 3000): Promise<WorkerEvent> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const hit = events.find(pred);
    if (hit) return hit;
    await Bun.sleep(10);
  }
  throw new Error(`timed out; saw ${events.map((e) => e.type).join(", ")}`);
}

const ended = (sessionId: string) => (e: WorkerEvent) =>
  e.type === "execution.ended" && e.sessionId === sessionId;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "fanout-oc-"));
  fake = new FakeOpenCode({ password: PASSWORD }).start();
  backend = makeBackend();
  events = [];
  backend.subscribe((e) => events.push(e));
  await backend.start();
  await waitFor((e) => e.type === "connection" && e.state === "up");
});

afterEach(async () => {
  await backend.stop();
  await fake.stop();
  rmSync(dir, { recursive: true, force: true });
});

const model = parseModelRef("opencode-go/deepseek-v4.1-flash");

describe("HttpBackend against the fake server", () => {
  test("runs a prompt to completion and reports usage", async () => {
    const s = await backend.createSession({
      directory: dir,
      model,
      title: "t1",
      permissions: [{ action: "webfetch", resource: "*", effect: "deny" }],
      metadata: { fanoutTask: "t1" },
    });
    expect(s.busy).toBe(false);
    await backend.prompt(s.id, dir, "do it");
    await waitFor(ended(s.id));

    expect(readFileSync(join(dir, "done.txt"), "utf8")).toBe("done\n");
    const types = events.filter((e) => "sessionId" in e && e.sessionId === s.id).map((e) => e.type);
    expect(types).toEqual([
      "execution.started",
      "tool",
      "tool",
      "usage",
      "text",
      "execution.ended",
    ]);
    expect(events.find((e) => e.type === "tool")).toMatchObject({
      name: "write",
      phase: "started",
    });

    const info = await backend.getSession(s.id, dir);
    expect(info).toMatchObject({ busy: false, outcome: "succeeded", costUsd: 0.002 });
    expect(info?.tokens).toMatchObject({ input: 1200, output: 80 });
    expect(await backend.lastAssistantText(s.id, dir)).toBe("DONE");

    const created = fake.sessions.get(s.id)!;
    expect(created.permissions).toEqual([{ action: "webfetch", resource: "*", effect: "deny" }]);
    expect(created.metadata).toEqual({ fanoutTask: "t1" });
  });

  test("surfaces native questions and resumes after an answer", async () => {
    fake.enqueue(scripts.askThenWrite("Which color?", ["red", "blue"]));
    const s = await backend.createSession({ directory: dir, model, title: "q" });
    await backend.prompt(s.id, dir, "ask first");

    const q = await waitFor((e) => e.type === "question");
    if (q.type !== "question") throw new Error("unreachable");
    expect(q.question.fields).toEqual([
      {
        key: "q0",
        title: "Which color?",
        description: "Which color?",
        options: ["red", "blue"],
        allowsCustom: true,
      },
    ]);
    expect((await backend.getSession(s.id, dir))?.busy).toBe(true);
    expect(await backend.pendingQuestions(s.id, dir)).toHaveLength(1);

    await backend.answerQuestion(s.id, dir, q.question.formId, { q0: "blue" });
    await waitFor(ended(s.id));
    expect(readFileSync(join(dir, "answer.txt"), "utf8")).toBe("blue\n");
    expect(events.some((e) => e.type === "question.closed")).toBe(true);
  });

  test("reports failed executions with the provider error", async () => {
    fake.enqueue(scripts.fail("rate limited"));
    const s = await backend.createSession({ directory: dir, model, title: "f" });
    await backend.prompt(s.id, dir, "x");
    expect(await waitFor(ended(s.id))).toMatchObject({ outcome: "failed", error: "rate limited" });
  });

  test("interrupts a hanging session", async () => {
    fake.enqueue(scripts.hang());
    const s = await backend.createSession({ directory: dir, model, title: "h" });
    await backend.prompt(s.id, dir, "x");
    await waitFor((e) => e.type === "execution.started");
    await backend.interrupt(s.id, dir);
    expect(await waitFor(ended(s.id))).toMatchObject({ outcome: "interrupted" });
  });

  test("forwards permission requests and can reject them", async () => {
    let decision = "";
    fake.enqueue(async (ctx) => {
      decision = await ctx.permission("shell", ["git push origin main"]);
    });
    const s = await backend.createSession({ directory: dir, model, title: "p" });
    await backend.prompt(s.id, dir, "x");
    const p = await waitFor((e) => e.type === "permission");
    if (p.type !== "permission") throw new Error("unreachable");
    expect(p).toMatchObject({ action: "shell", resources: ["git push origin main"] });
    await backend.rejectPermission(s.id, dir, p.requestId, "not allowed in fanout workers");
    await waitFor(ended(s.id));
    expect(decision).toBe("reject");
  });

  test("reconnects the event stream after a drop", async () => {
    fake.dropConnections();
    await waitFor((e) => e.type === "connection" && e.state === "down");
    events.length = 0;
    await waitFor((e) => e.type === "connection" && e.state === "up");
    const s = await backend.createSession({ directory: dir, model, title: "r" });
    await backend.prompt(s.id, dir, "x");
    await waitFor(ended(s.id));
  });

  test("lists models with prices", async () => {
    const models = await backend.listModels();
    expect(models[0]).toEqual({
      ref: "opencode-go/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      enabled: true,
      inputPerMTok: 0.15,
      outputPerMTok: 0.6,
      cacheReadPerMTok: 0.015,
      cacheWritePerMTok: 0.15,
    });
  });

  test("unknown sessions read as null and delete is idempotent", async () => {
    expect(await backend.getSession("ses_missing", dir)).toBeNull();
    await backend.deleteSession("ses_missing", dir);
  });

  test("switches agent", async () => {
    const s = await backend.createSession({ directory: dir, model, title: "a", agent: "plan" });
    expect(s.agent).toBe("plan");
    await backend.switchAgent(s.id, dir, "build");
    expect((await backend.getSession(s.id, dir))?.agent).toBe("build");
  });
});

describe("HttpBackend start-up checks", () => {
  test("a wrong password fails with a 401", async () => {
    const bad = makeBackend({ OC_PW: "wrong" });
    const err = await bad.start().catch((e) => e);
    expect(err).toBeInstanceOf(OpenCodeError);
    expect(err.status).toBe(401);
  });

  test("refuses an unsupported OpenCode version", async () => {
    const old = new FakeOpenCode({ version: "1.9.0" }).start();
    const b = new HttpBackend({
      mode: "attach",
      url: old.url,
      username: "opencode",
      passwordEnv: "UNSET",
      cwd: dir,
      env: {},
    });
    await expect(b.start()).rejects.toThrow(/outside the supported range/);
    await old.stop();
  });
});

describe("version check", () => {
  test("accepts 2.4+ within major 2", () => {
    expect(checkOpenCodeVersion("2.4.2").ok).toBe(true);
    expect(checkOpenCodeVersion("v2.9.0").ok).toBe(true);
    expect(checkOpenCodeVersion("2.3.9").ok).toBe(false);
    expect(checkOpenCodeVersion("3.0.0").ok).toBe(false);
  });
});

describe("mapEvent on payloads recorded from OpenCode 2.4.2", () => {
  test("execution, usage, tool and form events", () => {
    expect(
      mapEvent({
        id: "evt_1",
        type: "session.execution.succeeded",
        data: { sessionID: "ses_a" },
        durable: { aggregateID: "ses_a", seq: 39, version: 1 },
      }),
    ).toEqual({ type: "execution.ended", sessionId: "ses_a", outcome: "succeeded" });

    expect(
      mapEvent({
        type: "session.usage.updated",
        data: {
          sessionID: "ses_a",
          cost: 0.0123,
          tokens: { input: 3969, output: 90, reasoning: 0, cache: { read: 2816, write: 0 } },
        },
      }),
    ).toEqual({
      type: "usage",
      sessionId: "ses_a",
      costUsd: 0.0123,
      tokens: { input: 3969, output: 90, reasoning: 0, cacheRead: 2816, cacheWrite: 0 },
    });

    expect(
      mapEvent({
        type: "session.tool.input.started",
        location: { directory: "C:\\tmp\\x" },
        data: { sessionID: "ses_a", assistantMessageID: "msg_1", id: "call_1", name: "shell" },
      }),
    ).toEqual({
      type: "tool",
      sessionId: "ses_a",
      callId: "call_1",
      name: "shell",
      phase: "started",
    });

    const q = mapEvent({
      type: "form.created",
      data: {
        form: {
          id: "frm_1",
          sessionID: "ses_a",
          title: "Questions",
          metadata: { kind: "question", tool: { messageID: "msg_1", id: "call_2" } },
          fields: [
            {
              key: "q0",
              title: "Color choice",
              description: "Which color should I use for color.txt?",
              type: "string",
              options: [
                { value: "Red", label: "Red", description: "Write red" },
                { value: "Blue", label: "Blue", description: "Write blue" },
              ],
              custom: true,
            },
          ],
        },
      },
    });
    expect(q).toMatchObject({
      type: "question",
      sessionId: "ses_a",
      question: {
        formId: "frm_1",
        fields: [{ key: "q0", options: ["Red", "Blue"], allowsCustom: true }],
      },
    });

    expect(
      mapEvent({
        type: "session.execution.failed",
        data: { sessionID: "ses_a", error: { type: "APIError", message: "429 Too Many Requests" } },
      }),
    ).toMatchObject({ outcome: "failed", error: "429 Too Many Requests" });
  });

  test("ignores events fanout does not use", () => {
    expect(
      mapEvent({ type: "session.text.delta", data: { sessionID: "s", delta: "x" } }),
    ).toBeNull();
    expect(mapEvent({ type: "model.updated", data: {} })).toBeNull();
    expect(mapEvent("garbage")).toBeNull();
  });
});

describe("sseData", () => {
  test("splits events across chunk boundaries and CRLF", async () => {
    const chunks = ['data: {"a":1}\r\n\r\nda', 'ta: {"b":2}\n\n: comment\n\ndata: x\ndata: y\n\n'];
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
        c.close();
      },
    });
    const out: string[] = [];
    for await (const d of sseData(body)) out.push(d);
    expect(out).toEqual(['{"a":1}', '{"b":2}', "x\ny"]);
  });
});

describe("parseModelRef", () => {
  test("splits provider and model id at the first slash", () => {
    expect(parseModelRef("openrouter/qwen/qwen3-coder", "high")).toEqual({
      providerID: "openrouter",
      id: "qwen/qwen3-coder",
      variant: "high",
    });
    expect(() => parseModelRef("nope")).toThrow();
  });
});
