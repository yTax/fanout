import { randomBytes } from "node:crypto";
import type { Subprocess } from "bun";

export interface SpawnOptions {
  /** The OpenCode executable, plus any leading arguments before `serve`. */
  command: string[];
  port: number;
  passwordEnv: string;
  cwd: string;
  startTimeoutMs?: number;
}

export interface SpawnedServer {
  url: string;
  password: string;
  pid: number;
  /** Last lines of server output, for error messages. */
  logTail(): string;
  stop(): Promise<void>;
}

export class ServerStartError extends Error {
  override name = "ServerStartError";
}

const LISTENING = /listening on (https?:\/\/\S+)/i;
const TAIL_LINES = 50;

export async function killTree(proc: Subprocess, graceMs = 3000): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  if (process.platform === "win32") {
    // On Windows the binary is often an npm .cmd shim; killing only the shim leaves the
    // real server running, so kill the whole tree.
    Bun.spawnSync(["taskkill", "/PID", String(proc.pid), "/T", "/F"], {
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
  } else {
    proc.kill("SIGTERM");
  }
  const exited = await Promise.race([
    proc.exited.then(() => true),
    Bun.sleep(graceMs).then(() => false),
  ]);
  if (!exited) proc.kill("SIGKILL");
}

export async function spawnServer(opts: SpawnOptions): Promise<SpawnedServer> {
  const password = randomBytes(24).toString("base64url");
  const proc = Bun.spawn(
    [...opts.command, "serve", "--hostname", "127.0.0.1", "--port", String(opts.port)],
    {
      cwd: opts.cwd,
      env: { ...process.env, [opts.passwordEnv]: password },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    },
  );

  const tail: string[] = [];
  let resolveUrl: (url: string) => void = () => {};
  const urlFound = new Promise<string>((r) => {
    resolveUrl = r;
  });

  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let partial = "";
    for await (const chunk of stream) {
      partial += decoder.decode(chunk, { stream: true });
      const lines = partial.split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        tail.push(line);
        if (tail.length > TAIL_LINES) tail.shift();
        const m = LISTENING.exec(line);
        if (m?.[1]) resolveUrl(m[1]);
      }
    }
  };
  void drain(proc.stdout);
  void drain(proc.stderr);

  const timeoutMs = opts.startTimeoutMs ?? 30_000;
  const outcome = await Promise.race([
    urlFound.then((url) => ({ kind: "url" as const, url })),
    proc.exited.then((code) => ({ kind: "exit" as const, code })),
    Bun.sleep(timeoutMs).then(() => ({ kind: "timeout" as const })),
  ]);

  if (outcome.kind !== "url") {
    await killTree(proc);
    const why =
      outcome.kind === "exit"
        ? `exited with code ${outcome.code}`
        : `did not report a listening URL within ${timeoutMs}ms`;
    throw new ServerStartError(
      `'${opts.command.join(" ")} serve' ${why}.${tail.length ? `\n${tail.join("\n")}` : ""}`,
    );
  }

  return {
    url: outcome.url,
    password,
    pid: proc.pid,
    logTail: () => tail.join("\n"),
    stop: () => killTree(proc),
  };
}
