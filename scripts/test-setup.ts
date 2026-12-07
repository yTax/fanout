// Preloaded by `bun test` (see bunfig.toml). Tests create throwaway git repos and commits; run
// them against an empty git config so results do not depend on the developer's global settings
// (identity, commit signing, hooks) or on a CI runner having none.
import { afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "fanout-gitcfg-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const globalConfig = join(dir, "gitconfig");
writeFileSync(globalConfig, "[init]\n\tdefaultBranch = main\n");

process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_NAME = "fanout test";
process.env.GIT_AUTHOR_EMAIL = "test@fanout.invalid";
process.env.GIT_COMMITTER_NAME = "fanout test";
process.env.GIT_COMMITTER_EMAIL = "test@fanout.invalid";
