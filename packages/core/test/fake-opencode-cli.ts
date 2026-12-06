// Stand-in for `opencode` in cli-mode tests. Mimics `opencode run --format json` output as
// recorded from OpenCode 2.4.2. FAKE_OC_CLI selects the behavior: succeed | fail | hang.
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const out = (o: Record<string, unknown>) =>
  console.log(JSON.stringify({ timestamp: Date.now(), ...o }));

if (args[0] === "--version") {
  console.log("opencode v2.4.2");
  process.exit(0);
}
if (args[0] === "models") {
  console.log("opencode-go/deepseek-v4.1-flash\nopencode-go/glm-5.4");
  process.exit(0);
}
if (args[0] !== "run") process.exit(2);

const sessionID = args[args.indexOf("--session") + 1];
const message = args.at(-1) ?? "";
const behavior = process.env.FAKE_OC_CLI ?? "succeed";
const part = (type: string, extra: Record<string, unknown> = {}) => ({
  id: "prt_1",
  sessionID,
  type,
  ...extra,
});

out({ type: "step_start", sessionID, part: part("step-start") });
if (behavior === "hang") {
  setInterval(() => {}, 1000);
} else if (behavior === "fail") {
  out({
    type: "error",
    sessionID,
    error: { type: "provider.free-limit", message: "Free usage limit reached.", status: 429 },
  });
  process.exit(1);
} else {
  out({ type: "tool_use", sessionID, part: part("tool", { tool: "write", callID: "call_1" }) });
  writeFileSync("cli.txt", `${message.length}\n`);
  out({
    type: "step_finish",
    sessionID,
    part: part("step-finish", {
      tokens: { input: 4170, output: 88, reasoning: 0, cache: { read: 2816, write: 0 } },
      cost: 0.001,
    }),
  });
  out({ type: "text", sessionID, part: part("text", { text: "DONE" }) });
  out({
    type: "step_finish",
    sessionID,
    part: part("step-finish", {
      tokens: { input: 179, output: 4, reasoning: 0, cache: { read: 6912, write: 0 } },
      cost: 0.0005,
    }),
  });
}
