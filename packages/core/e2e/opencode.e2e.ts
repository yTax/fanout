// Runs the adapter against a real OpenCode install. Not part of `bun test`; run with
//   bun run e2e
// FANOUT_E2E_MODEL picks the model (default: opencode-go/deepseek-v4.1-flash). This makes real
// model calls and may cost money on paid models.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpBackend } from "../src/opencode/backend.ts";
import { parseModelRef, type WorkerEvent } from "../src/opencode/types.ts";
import { createTestRepo, type TestRepo } from "../test/helpers/repo.ts";

const model = parseModelRef(process.env.FANOUT_E2E_MODEL ?? "opencode-go/deepseek-v4.1-flash");
let repo: TestRepo;
let backend: HttpBackend;
const events: WorkerEvent[] = [];

async function until(pred: (e: WorkerEvent) => boolean, timeoutMs = 180_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const e = events.find(pred);
    if (e) return e;
    await Bun.sleep(100);
  }
  throw new Error(`timed out; saw ${[...new Set(events.map((e) => e.type))].join(", ")}`);
}

beforeAll(async () => {
  repo = await createTestRepo();
  backend = new HttpBackend({
    mode: "spawn",
    username: "opencode",
    passwordEnv: "OPENCODE_SERVER_PASSWORD",
    cwd: mkdtempSync(join(tmpdir(), "fanout-e2e-cwd-")),
  });
  backend.subscribe((e) => events.push(e));
  await backend.start();
});

afterAll(async () => {
  await backend?.stop();
  repo?.cleanup();
});

test("spawned server lists the configured model", async () => {
  const refs = (await backend.listModels()).map((m) => m.ref);
  expect(refs).toContain(`${model.providerID}/${model.id}`);
});

test("a session edits files in its directory and reports usage", async () => {
  const s = await backend.createSession({
    directory: repo.root,
    model,
    title: "fanout e2e",
    permissions: [{ action: "webfetch", resource: "*", effect: "deny" }],
  });
  await backend.prompt(
    s.id,
    repo.root,
    "Create a file named e2e.txt containing exactly the word ok. Do not run any other commands. Then reply DONE.",
  );
  const end = await until((e) => e.type === "execution.ended" && e.sessionId === s.id);
  expect(end).toMatchObject({ outcome: "succeeded" });
  expect(readFileSync(join(repo.root, "e2e.txt"), "utf8").trim()).toBe("ok");
  const info = await backend.getSession(s.id, repo.root);
  expect(info?.tokens.input).toBeGreaterThan(0);
  expect(events.some((e) => e.type === "usage" && e.sessionId === s.id)).toBe(true);
  await backend.deleteSession(s.id, repo.root);
}, 200_000);

test("native questions pause the session until answered", async () => {
  const s = await backend.createSession({ directory: repo.root, model, title: "fanout e2e q" });
  await backend.prompt(
    s.id,
    repo.root,
    "Before doing anything, use your question tool to ask me whether to use red or blue. Then create color.txt containing the chosen color in lowercase and reply DONE.",
  );
  const q = await until((e) => e.type === "question" && e.sessionId === s.id);
  if (q.type !== "question") throw new Error("unreachable");
  const field = q.question.fields[0]!;
  const blue = field.options.find((o) => o.toLowerCase() === "blue") ?? "blue";
  await backend.answerQuestion(s.id, repo.root, q.question.formId, { [field.key]: blue });
  const end = await until((e) => e.type === "execution.ended" && e.sessionId === s.id);
  expect(end).toMatchObject({ outcome: "succeeded" });
  expect(readFileSync(join(repo.root, "color.txt"), "utf8").trim().toLowerCase()).toBe("blue");
  rmSync(join(repo.root, "color.txt"));
}, 200_000);
