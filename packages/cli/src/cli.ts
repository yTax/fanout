import pkg from "../package.json" with { type: "json" };

export interface Io {
  out(line: string): void;
  err(line: string): void;
}

export const version: string = pkg.version;

const HELP = `fanout ${version}
Delegate coding tasks from an orchestrator model to OpenCode workers.

Usage: fanout <command> [options]

Options:
  -h, --help       Show this help
  -v, --version    Show the version
`;

export async function run(argv: readonly string[], io: Io): Promise<number> {
  const [first] = argv;

  if (first === undefined || first === "-h" || first === "--help" || first === "help") {
    io.out(HELP);
    return 0;
  }
  if (first === "-v" || first === "--version") {
    io.out(version);
    return 0;
  }

  io.err(`fanout: unknown command '${first}'. Run 'fanout --help' for usage.`);
  return 2;
}
