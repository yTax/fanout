// Stand-in for the `opencode` executable in spawn-mode tests:
//   bun fake-opencode-bin.ts serve --hostname 127.0.0.1 --port 0
// FAKE_OC_BEHAVIOR=exit makes it fail at start-up instead.
import { FakeOpenCode } from "./fake-opencode.ts";

if (process.env.FAKE_OC_BEHAVIOR === "exit") {
  console.error("fatal: config file is invalid");
  process.exit(3);
}
if (process.env.FAKE_OC_BEHAVIOR === "silent") {
  setInterval(() => {}, 1000);
} else {
  const fake = new FakeOpenCode({ password: process.env.OPENCODE_SERVER_PASSWORD ?? null }).start();
  console.log(`server listening on ${fake.url}`);
}
