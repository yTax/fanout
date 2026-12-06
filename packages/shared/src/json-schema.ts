import { z } from "zod";
import { Config } from "./config.ts";

export function configJsonSchema(): string {
  const schema = z.toJSONSchema(Config, { io: "input", unrepresentable: "any" });
  return `${JSON.stringify({ ...schema, title: "fanout config" }, null, 2)}\n`;
}
