import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { HttpBackend } from "../src/opencode/backend.ts";
import { ServerStartError, spawnServer } from "../src/opencode/server.ts";

const fakeBin = [process.execPath, join(import.meta.dir, "fake-opencode-bin.ts")];
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
  delete process.env.FAKE_OC_BEHAVIOR;
});

test("spawn mode starts a server with a generated password and stops it", async () => {
  const backend = new HttpBackend({
    mode: "spawn",
    command: fakeBin,
    username: "opencode",
    passwordEnv: "OPENCODE_SERVER_PASSWORD",
    cwd: import.meta.dir,
  });
  await backend.start();
  cleanup.push(() => backend.stop());
  const url = backend.url!;
  expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(await backend.version()).toBe("2.4.2");

  const unauthenticated = await fetch(`${url}/api/info`);
  expect(unauthenticated.status).toBe(401);

  await backend.stop();
  expect(await fetch(`${url}/api/info`).catch(() => "down")).toBe("down");
});

test("reports a server that exits during start-up, with its output", async () => {
  process.env.FAKE_OC_BEHAVIOR = "exit";
  const err = await spawnServer({
    command: fakeBin,
    port: 0,
    passwordEnv: "OPENCODE_SERVER_PASSWORD",
    cwd: import.meta.dir,
  }).catch((e) => e);
  expect(err).toBeInstanceOf(ServerStartError);
  expect(err.message).toContain("exited with code 3");
  expect(err.message).toContain("config file is invalid");
});

test("gives up on a server that never reports its URL", async () => {
  process.env.FAKE_OC_BEHAVIOR = "silent";
  const err = await spawnServer({
    command: fakeBin,
    port: 0,
    passwordEnv: "OPENCODE_SERVER_PASSWORD",
    cwd: import.meta.dir,
    startTimeoutMs: 1500,
  }).catch((e) => e);
  expect(err).toBeInstanceOf(ServerStartError);
  expect(err.message).toContain("did not report a listening URL");
});
