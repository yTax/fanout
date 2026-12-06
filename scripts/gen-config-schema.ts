import { join } from "node:path";
import { configJsonSchema } from "../packages/shared/src/json-schema.ts";

const out = join(import.meta.dir, "..", "schema", "config.schema.json");
await Bun.write(out, configJsonSchema());
console.log(`wrote ${out}`);
