import { expect, test } from "bun:test";
import { join } from "node:path";
import { configJsonSchema } from "../src/json-schema.ts";

test("committed config.schema.json is up to date (run `bun run gen:schema`)", async () => {
  const path = join(import.meta.dir, "..", "..", "..", "schema", "config.schema.json");
  const committed = await Bun.file(path).text();
  expect(committed.replaceAll("\r\n", "\n")).toBe(configJsonSchema());
});
