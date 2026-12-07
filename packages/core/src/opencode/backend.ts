import { mapEvent, OpenCodeClient } from "./client.ts";
import { type SpawnedServer, spawnServer } from "./server.ts";
import type {
  BackendCapabilities,
  CreateSessionOptions,
  FormAnswer,
  ModelInfo,
  Question,
  SessionInfo,
  WorkerBackend,
  WorkerEvent,
} from "./types.ts";

/** OpenCode versions this adapter is written and tested against. */
export const SUPPORTED_OPENCODE = ">=2.4.0 <3.0.0";
export const TESTED_OPENCODE = "2.4.2";

export function checkOpenCodeVersion(version: string): { ok: boolean; message: string } {
  const clean = version.replace(/^v/, "");
  const ok = Bun.semver.satisfies(clean, SUPPORTED_OPENCODE);
  return {
    ok,
    message: ok
      ? `OpenCode ${clean} is supported`
      : `OpenCode ${clean} is outside the supported range ${SUPPORTED_OPENCODE} (tested with ${TESTED_OPENCODE})`,
  };
}

export interface HttpBackendOptions {
  mode: "attach" | "spawn";
  /** attach mode: server to connect to. */
  url?: string;
  username: string;
  passwordEnv: string;
  /** spawn mode: the OpenCode executable and any leading arguments. */
  command?: string[];
  port?: number;
  cwd: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  reconnect?: { minMs: number; maxMs: number };
}

export class HttpBackend implements WorkerBackend {
  readonly mode: "attach" | "spawn";
  readonly capabilities: BackendCapabilities = { events: true, questions: true, permissions: true };

  private client: OpenCodeClient | null = null;
  private server: SpawnedServer | null = null;
  private listeners = new Set<(e: WorkerEvent) => void>();
  private abort: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private connected = false;

  constructor(private readonly opts: HttpBackendOptions) {
    this.mode = opts.mode;
  }

  get url(): string | null {
    return this.client?.baseUrl ?? null;
  }

  private get api(): OpenCodeClient {
    if (!this.client) throw new Error("OpenCode backend is not started");
    return this.client;
  }

  async start(): Promise<void> {
    if (this.client) return;
    const env = this.opts.env ?? process.env;
    if (this.opts.mode === "spawn") {
      this.server = await spawnServer({
        command: this.opts.command ?? ["opencode"],
        port: this.opts.port ?? 0,
        passwordEnv: this.opts.passwordEnv,
        cwd: this.opts.cwd,
      });
      this.client = new OpenCodeClient({
        baseUrl: this.server.url,
        username: this.opts.username,
        password: this.server.password,
        fetch: this.opts.fetch,
      });
    } else {
      if (!this.opts.url) throw new Error("attach mode needs opencode.url");
      this.client = new OpenCodeClient({
        baseUrl: this.opts.url,
        username: this.opts.username,
        password: env[this.opts.passwordEnv] ?? null,
        fetch: this.opts.fetch,
      });
    }

    try {
      const version = await this.client.version();
      const check = checkOpenCodeVersion(version);
      if (!check.ok) throw new Error(check.message);
    } catch (err) {
      await this.stop();
      throw err;
    }

    this.abort = new AbortController();
    this.loop = this.runEventLoop(this.abort.signal);
  }

  async stop(): Promise<void> {
    this.abort?.abort();
    await this.loop?.catch(() => {});
    this.loop = null;
    this.abort = null;
    await this.server?.stop();
    this.server = null;
    this.client = null;
    this.connected = false;
  }

  subscribe(listener: (event: WorkerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: WorkerEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch (err) {
        console.error("fanout: worker event listener failed:", err);
      }
    }
  }

  private setConnected(up: boolean, error?: string): void {
    if (up === this.connected) return;
    this.connected = up;
    this.emit(
      up ? { type: "connection", state: "up" } : { type: "connection", state: "down", error },
    );
  }

  private async runEventLoop(signal: AbortSignal): Promise<void> {
    const { minMs, maxMs } = this.opts.reconnect ?? { minMs: 250, maxMs: 5000 };
    let delay = minMs;
    while (!signal.aborted) {
      let error: string | undefined;
      try {
        for await (const raw of this.api.rawEvents(signal)) {
          this.setConnected(true);
          delay = minMs;
          const event = mapEvent(raw);
          if (event) this.emit(event);
        }
      } catch (err) {
        if (signal.aborted) return;
        error = (err as Error).message;
      }
      if (signal.aborted) return;
      this.setConnected(false, error ?? "event stream closed");
      await Bun.sleep(delay);
      delay = Math.min(delay * 2, maxMs);
    }
  }

  version(): Promise<string> {
    return this.api.version();
  }
  /** A freshly started server loads its model catalog asynchronously and reports [] until then. */
  async listModels(waitMs = 10_000): Promise<ModelInfo[]> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const models = await this.api.listModels();
      if (models.length || Date.now() >= deadline) return models;
      await Bun.sleep(250);
    }
  }
  createSession(opts: CreateSessionOptions): Promise<SessionInfo> {
    return this.api.createSession(opts);
  }
  getSession(sessionId: string, directory: string): Promise<SessionInfo | null> {
    return this.api.getSession(sessionId, directory);
  }
  deleteSession(sessionId: string, directory: string): Promise<void> {
    return this.api.deleteSession(sessionId, directory);
  }
  async releaseDirectory(directory: string): Promise<void> {
    // A debug endpoint in OpenCode 2.4; if it moves, removal falls back to retrying.
    await this.api.disposeLocation(directory).catch(() => {});
  }
  prompt(sessionId: string, directory: string, text: string): Promise<void> {
    return this.api.prompt(sessionId, directory, text);
  }
  interrupt(sessionId: string, directory: string): Promise<void> {
    return this.api.interrupt(sessionId, directory);
  }
  switchAgent(sessionId: string, directory: string, agent: string): Promise<void> {
    return this.api.switchAgent(sessionId, directory, agent);
  }
  lastAssistantText(sessionId: string, directory: string): Promise<string | null> {
    return this.api.lastAssistantText(sessionId, directory);
  }
  pendingQuestions(sessionId: string, directory: string): Promise<Question[]> {
    return this.api.pendingQuestions(sessionId, directory);
  }
  answerQuestion(
    sessionId: string,
    directory: string,
    formId: string,
    answer: FormAnswer,
  ): Promise<void> {
    return this.api.answerQuestion(sessionId, directory, formId, answer);
  }
  rejectPermission(
    sessionId: string,
    directory: string,
    requestId: string,
    message: string,
  ): Promise<void> {
    return this.api.rejectPermission(sessionId, directory, requestId, message);
  }
}
