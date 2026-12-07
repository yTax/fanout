import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveContract } from "@fanout/shared";
import { EngineError } from "../src/engine.ts";
import { branchExists, git } from "../src/git.ts";
import { integrate } from "../src/merge.ts";
import { parseModelRef } from "../src/opencode/types.ts";
import { scripts } from "./fake-opencode.ts";
import { BUN, createHarness, type Harness, requireFile } from "./helpers/harness.ts";

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

const brief = { title: "Add done file", brief: "Create done.txt containing done." };
const NO_RETRIES = { maxRetriesPerModel: 0, ladder: ["deepseek"] };
const wrongFile = scripts.succeed("other.txt", "not what was asked\n");

describe("task lifecycle", () => {
  test("dispatch, verify, approve and squash-merge", async () => {
    h = await createHarness({ contract: { commands: { test: requireFile("done.txt") } } });
    const view = await h.engine.dispatch(brief);
    expect(view.status).toBe("queued");
    await h.waitForStatus(view.id, "awaiting_review");

    const task = h.store.requireTask(view.id);
    expect(task.branch).toBe(`fanout/${view.id}`);
    expect(existsSync(join(task.worktreePath!, "done.txt"))).toBe(true);
    expect(task.costUsd).toBeCloseTo(0.002);

    const session = h.fake.sessions.get(task.sessionId!)!;
    expect(session.directory.toLowerCase()).toBe(task.worktreePath!.toLowerCase());
    expect(session.prompts[0]).toContain("# Task: Add done file");
    expect(session.permissions).toContainEqual({
      action: "external_directory",
      resource: "*",
      effect: "deny",
    });

    const result = await h.engine.result(view.id);
    expect(result.verification?.passed).toBe(true);
    expect(result.workerSummary).toBe("DONE");
    expect(result.files.map((f) => f.path)).toEqual(["done.txt"]);
    expect(result.diff).toContain("+done");

    const merged = await h.engine.review(view.id, { action: "approve" });
    expect(merged.status).toBe("merged");
    expect(await git(h.repo.root, ["show", "main:done.txt"])).toBe("done\n");
    const subject = (await git(h.repo.root, ["log", "-1", "--format=%s", "main"])).trim();
    expect(subject).toBe("feat: add done file");
    expect(existsSync(task.worktreePath!)).toBe(false);
    expect(await branchExists(h.repo.root, task.branch!)).toBe(false);

    const statuses = h.store
      .events({ taskId: view.id })
      .filter((e) => e.type === "task.status")
      .map((e) => e.payload.to);
    expect(statuses).toEqual([
      "preparing",
      "running",
      "verifying",
      "awaiting_review",
      "approved",
      "merged",
    ]);
    expect((await h.engine.result(view.id)).diff).toContain("+done");
  });

  test("checks run by fanout, not by the worker, decide the outcome", async () => {
    h = await createHarness({
      contract: { commands: { test: requireFile("other.txt") } },
      escalation: NO_RETRIES,
    });
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "failed");
    const t = h.store.requireTask(view.id);
    expect(t.statusReason).toContain("verification failed: test");
    const attempts = h.store.listAttempts(view.id);
    expect(attempts.map((a) => a.outcome)).toEqual(["failed_verification"]);
    const r = await h.engine.result(view.id);
    expect(r.verification?.checks.find((c) => c.name === "test")?.logPath).toBeTruthy();
  });

  test("files produced by the checks do not end up in the task branch", async () => {
    const writeJunk = `${BUN} -e "require('fs').writeFileSync('coverage.out', 'x')"`;
    h = await createHarness({ contract: { commands: { test: writeJunk } } });
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    const task = h.store.requireTask(view.id);
    expect(existsSync(join(task.worktreePath!, "coverage.out"))).toBe(false);
    await h.engine.review(view.id, { action: "approve" });
    const files = await git(h.repo.root, ["ls-tree", "-r", "--name-only", "main"]);
    expect(files).not.toContain("coverage.out");
  });

  test("a worker error fails the task when no retries are configured", async () => {
    h = await createHarness({ escalation: NO_RETRIES });
    h.fake.enqueue(scripts.fail("model overloaded"));
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "failed");
    expect(h.store.requireTask(view.id).statusReason).toBe(
      "worker failed: model overloaded; no retries left (tried deepseek)",
    );
  });

  test("revise sends feedback to the same session and verifies again", async () => {
    h = await createHarness();
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    h.fake.enqueue((ctx) => {
      ctx.writeFile("done.txt", "done, revised\n");
      ctx.usage(0.001, 100, 10);
      ctx.reply("Revised");
    });
    await h.engine.review(view.id, { action: "revise", feedback: "Say revised." });
    await h.waitForStatus(view.id, "awaiting_review");

    const task = h.store.requireTask(view.id);
    const session = h.fake.sessions.get(task.sessionId!)!;
    expect(session.prompts).toHaveLength(2);
    expect(session.prompts[1]).toContain("Say revised.");
    expect(h.store.listAttempts(view.id).map((a) => [a.n, a.outcome])).toEqual([
      [1, "passed"],
      [2, "passed"],
    ]);
    expect(task.costUsd).toBeCloseTo(0.003);
    expect((await h.engine.result(view.id)).workerSummary).toBe("Revised");
  });

  test("reject removes the worktree and the branch", async () => {
    h = await createHarness();
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    const task = h.store.requireTask(view.id);
    await h.engine.review(view.id, { action: "reject", reason: "wrong approach" });
    expect(h.store.requireTask(view.id)).toMatchObject({
      status: "rejected",
      statusReason: "wrong approach",
    });
    expect(existsSync(task.worktreePath!)).toBe(false);
    expect(await branchExists(h.repo.root, task.branch!)).toBe(false);
  });

  test("a merge conflict returns the task to review with the reason", async () => {
    h = await createHarness();
    h.fake.enqueue((ctx) => {
      ctx.writeFile("README.md", "worker version\n");
      ctx.reply("done");
    });
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    h.repo.write("README.md", "someone else's version\n");
    await h.repo.commit("concurrent edit");

    const err = await h.engine.review(view.id, { action: "approve" }).catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err.code).toBe("conflict");
    expect(h.store.requireTask(view.id)).toMatchObject({ status: "awaiting_review" });
    expect(h.store.requireTask(view.id).statusReason).toContain("README.md");
  });

  test("setup commands run in the new worktree before the worker", async () => {
    const setup = `${BUN} -e "require('fs').writeFileSync('setup-ran', '')"`;
    h = await createHarness({
      worktrees: { setup: [setup] },
      contract: { commands: { test: requireFile("setup-ran") } },
    });
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
  });

  test("a failing setup command fails the task before any model call", async () => {
    h = await createHarness({ worktrees: { setup: [`${BUN} -e "process.exit(4)"`] } });
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "failed");
    expect(h.store.requireTask(view.id).statusReason).toContain("setup command failed");
    expect(h.fake.sessions.size).toBe(0);
  });
});

describe("scheduling", () => {
  test("respects maxConcurrent", async () => {
    h = await createHarness({ workers: { maxConcurrent: 2 } });
    h.fake.defaultScript = scripts.hang();
    const ids = [];
    for (let i = 0; i < 3; i++)
      ids.push((await h.engine.dispatch({ ...brief, title: `t${i}` })).id);
    await h.waitForStatus(ids[0]!, "running");
    await h.waitForStatus(ids[1]!, "running");
    await Bun.sleep(200);
    expect(h.store.requireTask(ids[2]!).status).toBe("queued");

    await h.engine.cancel(ids[0]!);
    await h.waitForStatus(ids[2]!, "running");
  });

  test("dependent tasks start after their dependency is merged, on top of it", async () => {
    h = await createHarness({ contract: { commands: { test: requireFile("done.txt") } } });
    const a = await h.engine.dispatch(brief);
    h.fake.enqueue(scripts.succeed("done.txt", "done\n"), scripts.succeed("second.txt", "2\n"));
    const b = await h.engine.dispatch({
      title: "Second",
      brief: "Needs done.txt from the first task.",
      dependsOn: [a.id],
    });
    await h.waitForStatus(a.id, "awaiting_review");
    await Bun.sleep(150);
    expect(h.store.requireTask(b.id).status).toBe("queued");

    await h.engine.review(a.id, { action: "approve" });
    await h.waitForStatus(b.id, "awaiting_review");
    const bTask = h.store.requireTask(b.id);
    expect(readFileSync(join(bTask.worktreePath!, "done.txt"), "utf8")).toBe("done\n");
  });

  test("a dependent of a rejected task fails", async () => {
    h = await createHarness();
    const a = await h.engine.dispatch(brief);
    const b = await h.engine.dispatch({ ...brief, title: "after", dependsOn: [a.id] });
    await h.waitForStatus(a.id, "awaiting_review");
    await h.engine.review(a.id, { action: "reject" });
    await h.waitForStatus(b.id, "failed");
    expect(h.store.requireTask(b.id).statusReason).toBe(`dependency ${a.id} is rejected`);
  });
});

describe("worker interaction", () => {
  test("cancel interrupts a running worker and keeps its branch", async () => {
    h = await createHarness();
    h.fake.enqueue(scripts.hang());
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "running");
    const task = h.store.requireTask(view.id);
    const cancelled = await h.engine.cancel(view.id, "no longer needed");
    expect(cancelled).toMatchObject({ status: "cancelled", statusReason: "no longer needed" });
    await Bun.sleep(100);
    expect(h.store.requireTask(view.id).status).toBe("cancelled");
    expect(existsSync(task.worktreePath!)).toBe(false);
    expect(await branchExists(h.repo.root, task.branch!)).toBe(true);
  });

  test("permission requests are rejected and recorded", async () => {
    h = await createHarness();
    let decision = "";
    h.fake.enqueue(async (ctx) => {
      decision = await ctx.permission("read", ["/home/user/.env"]);
      ctx.writeFile("done.txt", "done\n");
      ctx.reply("done");
    });
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    expect(decision).toBe("reject");
    const ev = h.store
      .events({ taskId: view.id })
      .find((e) => e.type === "worker.permission_denied");
    expect(ev?.payload).toEqual({ action: "read", resources: ["/home/user/.env"] });
  });

  test("tool calls and replies are recorded as task events", async () => {
    h = await createHarness();
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    const types = h.store.events({ taskId: view.id }).map((e) => e.type);
    expect(types).toContain("worker.tool");
    expect(types).toContain("worker.text");
    expect(types).toContain("verification");
  });
});

describe("wait", () => {
  test("returns when a task needs attention", async () => {
    h = await createHarness();
    const view = await h.engine.dispatch(brief);
    const ready = await h.engine.wait({ ids: [view.id], timeoutMs: 20_000 });
    expect(ready.map((t) => [t.id, t.status])).toEqual([[view.id, "awaiting_review"]]);
  });

  test("returns an empty list on timeout", async () => {
    h = await createHarness();
    h.fake.enqueue(scripts.hang());
    const view = await h.engine.dispatch(brief);
    expect(await h.engine.wait({ ids: [view.id], timeoutMs: 300 })).toEqual([]);
  });
});

describe("validation", () => {
  test("rejects unknown workers, dependencies and branches", async () => {
    h = await createHarness();
    await expect(h.engine.dispatch({ ...brief, model: "gpt-9" })).rejects.toThrow(/unknown worker/);
    await expect(h.engine.dispatch({ ...brief, dependsOn: ["nope"] })).rejects.toThrow(
      /no task nope/,
    );
    await expect(h.engine.dispatch({ ...brief, baseBranch: "nope" })).rejects.toThrow(
      /does not exist/,
    );
    await expect(h.engine.dispatch({ title: "" })).rejects.toThrow(EngineError);
  });

  test("review only applies to tasks awaiting review", async () => {
    h = await createHarness();
    h.fake.enqueue(scripts.hang());
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "running");
    const err = await h.engine.review(view.id, { action: "approve" }).catch((e) => e);
    expect(err.code).toBe("conflict");
  });
});

describe("restart", () => {
  test("a worker that finished while the daemon was down is verified on start", async () => {
    h = await createHarness();
    h.fake.enqueue(async (ctx) => {
      await Bun.sleep(300);
      ctx.writeFile("done.txt", "done\n");
      ctx.usage(0.002, 1000, 100);
      ctx.reply("DONE");
    });
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "running");
    await h.engine.stop();
    const sessionId = h.store.requireTask(view.id).sessionId!;
    while (h.fake.sessions.get(sessionId)?.outcome !== "succeeded") await Bun.sleep(20);
    expect(h.store.requireTask(view.id).status).toBe("running");

    await h.restart();
    await h.waitForStatus(view.id, "awaiting_review");
    expect(h.store.listAttempts(view.id).map((a) => [a.n, a.outcome])).toEqual([[1, "passed"]]);
  });

  test("a session that ends while the new daemon is still recovering is handled once", async () => {
    h = await createHarness();
    h.fake.enqueue(async (ctx) => {
      await Bun.sleep(300);
      ctx.writeFile("done.txt", "done\n");
      ctx.reply("DONE");
    });
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "running");
    await h.engine.stop();
    // Slow recovery down so the session's end event arrives in the middle of it.
    const getSession = h.backend.getSession.bind(h.backend);
    h.backend.getSession = async (...args) => {
      await Bun.sleep(600);
      return getSession(...args);
    };

    await h.restart();
    await h.waitForStatus(view.id, "awaiting_review");
    expect(h.store.listAttempts(view.id).map((a) => [a.n, a.outcome])).toEqual([[1, "passed"]]);
    const verifications = h.store
      .events({ taskId: view.id })
      .filter((e) => e.type === "verification");
    expect(verifications).toHaveLength(1);
  });

  test("tasks caught between steps become interrupted, and an interrupted merge goes back to review", async () => {
    h = await createHarness();
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    await h.engine.stop();
    h.store.transition(view.id, "approved");
    const stranded = h.store.createTask({
      title: "stranded",
      brief: "x",
      kind: "feature",
      tags: [],
      contract: resolveContract(h.config.contract, undefined),
      model: "deepseek",
      interactionMode: "review_at_end",
      baseBranch: "main",
      dependsOn: [],
    });
    h.store.transition(stranded.id, "preparing");

    await h.restart();
    expect(h.store.requireTask(stranded.id)).toMatchObject({
      status: "interrupted",
      statusReason: "the daemon stopped while the task was preparing",
    });
    expect(h.store.requireTask(view.id).status).toBe("awaiting_review");
    expect((await h.engine.review(view.id, { action: "approve" })).status).toBe("merged");
  });

  test("a session that stopped with its server is marked interrupted", async () => {
    h = await createHarness();
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    await h.engine.stop();
    // A session that never got to finish: idle, with no outcome.
    const session = await h.backend.createSession({
      directory: h.repo.root,
      model: parseModelRef("opencode-go/deepseek-v4.1-flash"),
      title: "cut off",
    });
    const task = h.store.createTask({
      title: "cut off",
      brief: "x",
      kind: "feature",
      tags: [],
      contract: resolveContract(h.config.contract, undefined),
      model: "deepseek",
      interactionMode: "review_at_end",
      baseBranch: "main",
      dependsOn: [],
    });
    h.store.transition(task.id, "preparing");
    h.store.startAttempt(task.id, "deepseek", session.id);
    h.store.transition(task.id, "running", {
      patch: { sessionId: session.id, worktreePath: h.repo.root },
    });

    await h.restart();
    await h.waitForStatus(task.id, "interrupted");
    expect(h.store.requireTask(task.id).statusReason).toBe(
      "the worker stopped with the previous daemon",
    );
    expect(h.store.listAttempts(task.id).map((a) => a.outcome)).toEqual(["interrupted"]);
  });
});

describe("cost", () => {
  const noCost: Parameters<typeof h.fake.enqueue>[0] = (ctx) => {
    ctx.writeFile("done.txt", "done\n");
    // Subscription plans report tokens but no cost.
    ctx.usage(0, 1_000_000, 100_000);
    ctx.reply("DONE");
  };

  test("prices tokens from the catalog when OpenCode reports no cost", async () => {
    h = await createHarness();
    h.fake.enqueue(noCost);
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    // deepseek-v4.1-flash in the fake catalog: $0.15 in, $0.60 out per million tokens.
    const task = h.store.requireTask(view.id);
    expect(task.costUsd).toBeCloseTo(0.15 + 0.06);
    expect(task.costEstimated).toBe(true);
    expect(h.engine.view(view.id).costEstimated).toBe(true);
  });

  test("a price in the config wins over the catalog", async () => {
    h = await createHarness({
      workers: {
        models: {
          deepseek: {
            model: "opencode-go/deepseek-v4.1-flash",
            inputPerMTok: 0.5,
            outputPerMTok: 1,
          },
          glm: { model: "opencode-go/glm-5.4" },
        },
      },
    });
    h.fake.enqueue(noCost);
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    expect(h.store.requireTask(view.id).costUsd).toBeCloseTo(0.5 + 0.1);
  });

  test("reported costs are used as they are", async () => {
    h = await createHarness();
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    expect(h.store.requireTask(view.id)).toMatchObject({ costEstimated: false });
    expect(h.store.requireTask(view.id).costUsd).toBeCloseTo(0.002);
  });

  test("a task that passes its cost limit is stopped and fails", async () => {
    h = await createHarness({ contract: { maxCostUsd: 0.01 } });
    h.fake.enqueue(async (ctx) => {
      ctx.usage(0.02, 100, 10);
      await ctx.hang();
    });
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "failed");
    const task = h.store.requireTask(view.id);
    expect(task.statusReason).toBe(
      "cost limit reached: $0.0200 spent, contract.maxCostUsd is $0.0100",
    );
    const session = h.fake.sessions.get(task.sessionId!)!;
    expect(session.outcome).toBe("interrupted");
    expect(h.store.listAttempts(view.id).map((a) => a.outcome)).toEqual(["failed"]);
  });

  test("a task that runs past its time limit is stopped and fails", async () => {
    h = await createHarness({ contract: { maxDurationMin: 0.005 } });
    h.fake.enqueue(scripts.hang());
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "failed");
    expect(h.store.requireTask(view.id).statusReason).toContain("time limit reached");
  });

  test("dispatch is refused once the session budget is spent", async () => {
    h = await createHarness({ budget: { sessionMaxUsd: 0.001 } });
    const first = await h.engine.dispatch(brief);
    await h.waitForStatus(first.id, "awaiting_review");
    expect(h.engine.sessionSpend()).toBeCloseTo(0.002);
    const err = await h.engine.dispatch(brief).catch((e) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect(err.code).toBe("budget");
    expect(err.message).toContain("session budget reached: $0.0020 spent");
  });
});

describe("cleanup", () => {
  test("the worker's directory is released before the worktree is removed", async () => {
    h = await createHarness();
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    const path = h.store.requireTask(view.id).worktreePath!;
    await h.engine.review(view.id, { action: "approve" });
    expect(h.fake.disposedLocations.map((p) => p.toLowerCase())).toContain(path.toLowerCase());
  });

  test("a worktree that cannot be removed does not undo the merge", async () => {
    h = await createHarness();
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    const path = h.store.requireTask(view.id).worktreePath!;
    h.worktrees.remove = async () => {
      throw new Error("Directory not empty");
    };
    const merged = await h.engine.review(view.id, { action: "approve" });
    expect(merged.status).toBe("merged");
    expect(merged.statusReason).toContain("could not be removed");
    expect(merged.worktreePath).toBe(path);
    expect(await git(h.repo.root, ["show", "main:done.txt"])).toBe("done\n");
    const ev = h.store
      .events({ taskId: view.id })
      .find((e) => e.type === "worktree.cleanup_failed");
    expect(ev?.payload.error).toBe("Directory not empty");
  });

  test("an approved task whose merge landed before a restart becomes merged", async () => {
    h = await createHarness();
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    await h.engine.stop();
    const task = h.store.requireTask(view.id);
    await integrate({
      repoRoot: h.repo.root,
      baseBranch: "main",
      taskBranch: task.branch!,
      strategy: "squash",
      message: "feat: done",
    });
    h.store.transition(view.id, "approved");

    await h.restart();
    expect(h.store.requireTask(view.id)).toMatchObject({
      status: "merged",
      statusReason: "merged into main before the daemon stopped",
      worktreePath: null,
    });
    expect(await branchExists(h.repo.root, task.branch!)).toBe(false);
  });
});

describe("retries and escalation", () => {
  const needsDone = { contract: { commands: { test: requireFile("done.txt") } } };

  test("a failed check goes back to the same worker with the output", async () => {
    h = await createHarness(needsDone);
    h.fake.enqueue(wrongFile);
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");

    const task = h.store.requireTask(view.id);
    const session = h.fake.sessions.get(task.sessionId!)!;
    expect(session.prompts).toHaveLength(2);
    expect(session.prompts[1]).toContain("did not pass");
    expect(session.prompts[1]).toContain("- test: exit code 1");
    expect(h.store.listAttempts(view.id).map((a) => [a.model, a.outcome])).toEqual([
      ["deepseek", "failed_verification"],
      ["deepseek", "passed"],
    ]);
    const statuses = h.store
      .events({ taskId: view.id })
      .filter((e) => e.type === "task.status")
      .map((e) => e.payload.to);
    expect(statuses).toContain("retrying");
  });

  test("after its retries the task moves to the next model in a fresh session", async () => {
    h = await createHarness({ ...needsDone, escalation: { maxRetriesPerModel: 1 } });
    h.fake.enqueue(wrongFile, wrongFile);
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");

    const task = h.store.requireTask(view.id);
    expect(task.model).toBe("glm");
    expect(h.store.listAttempts(view.id).map((a) => [a.model, a.outcome])).toEqual([
      ["deepseek", "failed_verification"],
      ["deepseek", "failed_verification"],
      ["glm", "passed"],
    ]);
    const glm = h.fake.sessions.get(task.sessionId!)!;
    expect(glm.model?.id).toBe("glm-5.4");
    expect(glm.prompts).toHaveLength(1);
    expect(glm.prompts[0]).toContain("# Task: Add done file");
    expect(glm.prompts[0]).toContain("## Earlier attempts");
    expect(glm.prompts[0]).toContain("+not what was asked");
    expect(h.fake.sessions.size).toBe(2);
  });

  test("the task fails once the ladder is used up", async () => {
    h = await createHarness({ ...needsDone, escalation: { maxRetriesPerModel: 0 } });
    h.fake.defaultScript = wrongFile;
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "failed");
    expect(h.store.requireTask(view.id).statusReason).toContain(
      "no retries left (tried deepseek, glm)",
    );
  });

  test("a model chosen outside the ladder is retried but not replaced", async () => {
    h = await createHarness({ ...needsDone, escalation: { maxRetriesPerModel: 1 } });
    h.fake.defaultScript = wrongFile;
    const view = await h.engine.dispatch({ ...brief, model: "deepseek-pro" });
    await h.waitForStatus(view.id, "failed");
    expect(h.store.listAttempts(view.id).map((a) => a.model)).toEqual([
      "deepseek-pro",
      "deepseek-pro",
    ]);
  });

  test("a failed model call is retried", async () => {
    h = await createHarness();
    h.fake.enqueue(scripts.fail("model overloaded"));
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
    expect(h.store.listAttempts(view.id).map((a) => a.outcome)).toEqual(["failed", "passed"]);
    const task = h.store.requireTask(view.id);
    expect(h.fake.sessions.get(task.sessionId!)!.prompts[1]).toContain(
      "The model call failed: model overloaded",
    );
  });
});

describe("questions and plans", () => {
  const ask: Parameters<typeof h.fake.enqueue>[0] = (ctx) => {
    ctx.usage(0.001, 100, 10);
    ctx.reply(
      "I need a decision.\n\n<<QUESTION>>\nquestion: Which file name?\noptions: done.txt | finished.txt\ncontext: The brief names both.\n<<END>>",
    );
  };
  const proposePlan =
    (plan: string): Parameters<typeof h.fake.enqueue>[0] =>
    (ctx) => {
      ctx.usage(0.001, 100, 10);
      ctx.reply(plan);
    };
  const sessionOf = (id: string) => h.fake.sessions.get(h.store.requireTask(id).sessionId!)!;
  const outcomes = (id: string) => h.store.listAttempts(id).map((a) => a.outcome);

  test("a question from the worker's tool waits for the answer in the same turn", async () => {
    h = await createHarness();
    h.fake.enqueue(scripts.askThenWrite("Which color?", ["red", "blue"]));
    const view = await h.engine.dispatch({ ...brief, mode: "ask_when_unsure" });
    await h.waitForStatus(view.id, "needs_input");
    expect(h.engine.view(view.id).pendingQuestion).toMatchObject({
      source: "form",
      question: "Which color?",
      options: ["red", "blue"],
    });

    const answered = await h.engine.answer(view.id, { answer: "blue" });
    expect(answered.status).toBe("running");
    expect(answered.pendingQuestion).toBeNull();
    await h.waitForStatus(view.id, "awaiting_review");
    expect(
      await git(h.repo.root, ["show", `${h.store.requireTask(view.id).branch}:answer.txt`]),
    ).toBe("blue\n");
    expect(sessionOf(view.id).prompts).toHaveLength(1);
    expect(outcomes(view.id)).toEqual(["passed"]);
  });

  test("time spent waiting for an answer does not count toward the time limit", async () => {
    h = await createHarness({ contract: { maxDurationMin: 0.01 } });
    h.fake.enqueue(scripts.askThenWrite());
    const view = await h.engine.dispatch({ ...brief, mode: "ask_when_unsure" });
    await h.waitForStatus(view.id, "needs_input");
    await Bun.sleep(900);
    expect(h.store.requireTask(view.id).status).toBe("needs_input");
    await h.engine.answer(view.id, { answer: "red" });
    await h.waitForStatus(view.id, "awaiting_review");
  });

  test("a question answered in OpenCode itself lets the task run on", async () => {
    h = await createHarness();
    h.fake.enqueue(scripts.askThenWrite());
    const view = await h.engine.dispatch({ ...brief, mode: "ask_when_unsure" });
    await h.waitForStatus(view.id, "needs_input");
    const task = h.store.requireTask(view.id);
    const formId = task.pendingQuestion!.formId!;
    await h.backend.answerQuestion(task.sessionId!, task.worktreePath!, formId, { q0: "red" });
    await h.waitForStatus(view.id, "awaiting_review");
    expect(h.store.requireTask(view.id).statusReason).not.toContain("question");
  });

  test("a question block in the reply is answered with a new prompt to the same session", async () => {
    h = await createHarness();
    h.fake.enqueue(ask, scripts.succeed());
    const view = await h.engine.dispatch({ ...brief, mode: "ask_when_unsure" });
    await h.waitForStatus(view.id, "needs_input");
    expect(h.engine.view(view.id).pendingQuestion).toMatchObject({
      source: "marker",
      question: "Which file name?",
      options: ["done.txt", "finished.txt"],
      context: "The brief names both.",
    });
    expect(outcomes(view.id)).toEqual(["asked"]);

    await h.engine.answer(view.id, { answer: "done.txt" });
    await h.waitForStatus(view.id, "awaiting_review");
    const session = sessionOf(view.id);
    expect(session.prompts).toHaveLength(2);
    expect(session.prompts[1]).toStartWith("The answer to your question:\n\ndone.txt\n");
    expect(outcomes(view.id)).toEqual(["asked", "passed"]);
  });

  test("a question survives a daemon restart", async () => {
    h = await createHarness();
    h.fake.enqueue(ask, scripts.succeed());
    const view = await h.engine.dispatch({ ...brief, mode: "ask_when_unsure" });
    await h.waitForStatus(view.id, "needs_input");
    await h.restart();
    expect(h.store.requireTask(view.id).status).toBe("needs_input");
    await h.engine.answer(view.id, { answer: "done.txt" });
    await h.waitForStatus(view.id, "awaiting_review");
  });

  test("question blocks are ignored in review_at_end", async () => {
    h = await createHarness();
    h.fake.enqueue((ctx) => {
      ctx.writeFile("done.txt", "done\n");
      ctx.reply("<<QUESTION>>\nquestion: Anything?\n<<END>>");
    });
    const view = await h.engine.dispatch(brief);
    await h.waitForStatus(view.id, "awaiting_review");
  });

  test("answers are checked", async () => {
    h = await createHarness();
    h.fake.enqueue(ask);
    const view = await h.engine.dispatch({ ...brief, mode: "ask_when_unsure" });
    const early = await h.engine.answer(view.id, { answer: "x" }).catch((e) => e);
    expect(early.code).toBe("conflict");
    await h.waitForStatus(view.id, "needs_input");
    const empty = await h.engine.answer(view.id, { answer: "  " }).catch((e) => e);
    expect(empty).toBeInstanceOf(EngineError);
    expect(empty.code).toBe("invalid");
  });

  test("plan_first plans with the plan agent, then builds with the build agent", async () => {
    h = await createHarness();
    h.fake.enqueue(proposePlan("1. Add done.txt.\n2. Nothing else."), scripts.succeed());
    const view = await h.engine.dispatch({ ...brief, mode: "plan_first" });
    await h.waitForStatus(view.id, "needs_input");
    const session = sessionOf(view.id);
    expect(session.agent).toBe("plan");
    expect(session.prompts[0]).toContain("## First, a plan");
    expect(h.engine.view(view.id).pendingQuestion).toMatchObject({
      source: "plan",
      context: "1. Add done.txt.\n2. Nothing else.",
    });

    await h.engine.answer(view.id, { answer: "Also keep it to one line." });
    await h.waitForStatus(view.id, "awaiting_review");
    expect(session.agent).toBe("build");
    expect(session.prompts[1]).toStartWith(
      "Your plan is approved. Make these changes to it first:\n\nAlso keep it to one line.",
    );
    expect(outcomes(view.id)).toEqual(["asked", "passed"]);
  });

  test("a plan sent back comes back revised before anything is built", async () => {
    h = await createHarness();
    h.fake.enqueue(proposePlan("Plan A"), proposePlan("Plan B"), scripts.succeed());
    const view = await h.engine.dispatch({ ...brief, mode: "plan_first" });
    await h.waitForStatus(view.id, "needs_input");
    const missing = await h.engine.answer(view.id, { approve: false }).catch((e) => e);
    expect(missing.code).toBe("invalid");

    await h.engine.answer(view.id, { approve: false, answer: "Use a different name." });
    await h.waitForStatus(view.id, "needs_input");
    expect(h.engine.view(view.id).pendingQuestion?.context).toBe("Plan B");
    const session = sessionOf(view.id);
    expect(session.agent).toBe("plan");
    expect(session.prompts[1]).toContain("Use a different name.");

    await h.engine.answer(view.id, {});
    await h.waitForStatus(view.id, "awaiting_review");
    expect(outcomes(view.id)).toEqual(["asked", "asked", "passed"]);
  });
});
