import { describe, expect, test } from "bun:test";
import { run, version } from "../src/cli.ts";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

describe("cli", () => {
  test("prints help with no arguments", async () => {
    const c = capture();
    expect(await run([], c.io)).toBe(0);
    expect(c.out.join("\n")).toContain("Usage: fanout <command>");
  });

  test("prints the package version", async () => {
    const c = capture();
    expect(await run(["--version"], c.io)).toBe(0);
    expect(c.out).toEqual([version]);
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("rejects unknown commands with exit code 2", async () => {
    const c = capture();
    expect(await run(["frobnicate"], c.io)).toBe(2);
    expect(c.err[0]).toContain("unknown command 'frobnicate'");
  });
});
