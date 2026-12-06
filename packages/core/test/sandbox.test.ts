import { describe, expect, test } from "bun:test";
import { Config } from "@fanout/shared";
import { firstMatch, matchesPath, workerPermissions } from "../src/sandbox.ts";

const cfg = Config.parse({});

describe("workerPermissions", () => {
  test("blocks outside access, forbidden paths, denied commands and the network", () => {
    const rules = workerPermissions({
      sandbox: cfg.sandbox,
      forbiddenPaths: [".env*", ".github/workflows/**"],
      interactionMode: "review_at_end",
    });
    expect(rules).toContainEqual({ action: "external_directory", resource: "*", effect: "deny" });
    expect(rules).toContainEqual({ action: "edit", resource: ".env*", effect: "deny" });
    expect(rules).toContainEqual({
      action: "edit",
      resource: ".github/workflows/**",
      effect: "deny",
    });
    expect(rules).toContainEqual({ action: "shell", resource: "git push*", effect: "deny" });
    expect(rules).toContainEqual({ action: "webfetch", resource: "*", effect: "deny" });
    expect(rules.at(-1)).toEqual({ action: "question", resource: "*", effect: "deny" });
  });

  test("allows questions only in interactive modes", () => {
    for (const mode of ["ask_when_unsure", "plan_first"] as const) {
      const rules = workerPermissions({
        sandbox: cfg.sandbox,
        forbiddenPaths: [],
        interactionMode: mode,
      });
      expect(rules.at(-1)).toEqual({ action: "question", resource: "*", effect: "allow" });
    }
  });

  test("leaves the network open when configured", () => {
    const sandbox = Config.parse({ sandbox: { network: true } }).sandbox;
    const rules = workerPermissions({
      sandbox,
      forbiddenPaths: [],
      interactionMode: "review_at_end",
    });
    expect(rules.some((r) => r.action === "webfetch")).toBe(false);
  });
});

describe("matchesPath", () => {
  test("slashless patterns match file names at any depth", () => {
    expect(matchesPath(".env", ".env*")).toBe(true);
    expect(matchesPath("config/.env.local", ".env*")).toBe(true);
    expect(matchesPath("certs/server.pem", "**/*.pem")).toBe(true);
    expect(matchesPath("server.pem", "*.pem")).toBe(true);
    expect(matchesPath("src/environment.ts", ".env*")).toBe(false);
  });

  test("patterns with a slash are anchored at the repository root", () => {
    expect(matchesPath(".github/workflows/ci.yml", ".github/workflows/**")).toBe(true);
    expect(matchesPath("docs/.github/workflows/ci.yml", ".github/workflows/**")).toBe(false);
    expect(matchesPath("src\\a.ts", "src/*.ts")).toBe(true);
  });

  test("firstMatch reports which rule matched", () => {
    expect(firstMatch("a/b/key.pem", [".env*", "**/*.pem"])).toBe("**/*.pem");
    expect(firstMatch("src/a.ts", [".env*"])).toBeNull();
  });
});
