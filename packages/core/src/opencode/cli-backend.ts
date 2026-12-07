import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ZERO_TOKENS } from "@fanout/shared";
import type { Subprocess } from "bun";
import { toTokenUsage } from "./client.ts";
import { killTree } from "./server.ts";
import type {
  BackendCapabilities,
  CreateSessionOptions,
  ModelInfo,
  ModelRef,
  Question,
  SessionInfo,
  WorkerBackend,
  WorkerEvent,
} from "./types.ts";

// Fallback that drives `opencode run --format json` per prompt. No live server: there are no
// native questions, no per-session permission rules, and sessions are only known to this
// process. Use attach or spawn mode when possible.

// npm installs opencode as a .cmd shim on Windows, which goes through cmd.exe and its
// 8191-character command line limit; longer prompts are passed as an attached file.
const MAX_INLINE_PROMPT = 6000;

interface CliSession {
  info: SessionInfo;
  title: string;
  proc: Subprocess | null;
  lastText: string | null;
}

export interface CliBackendOptions {
  command?: string[];
  env?: Record<string, string | undefined>;
}

export class CliBackend implements WorkerBackend {
  readonly mode = "cli" as const;
  readonly capabilities: BackendCapabilities = {
    events: true,
    questions: false,
    permissions: false,
  };
  readonly url = null;

  private readonly command: string[];
  private readonly sessions = new Map<string, CliSession>();
  private readonly listeners = new Set<(e: WorkerEvent) => void>();

  constructor(private readonly opts: CliBackendOptions = {}) {
    this.command = opts.command ?? ["opencode"];
  }

  private async run(args: string[], cwd?: string): Promise<string> {
    const proc = Bun.spawn([...this.command, ...args], {
      cwd,
      env: { ...process.env, ...this.opts.env },
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(`opencode ${args[0]} failed (${code}): ${err.trim()}`);
    return out;
  }

  async start(): Promise<void> {
    await this.version();
  }

  async stop(): Promise<void> {
    await Promise.all(
      [...this.sessions.values()].map((s) => (s.proc ? killTree(s.proc) : Promise.resolve())),
    );
  }

  async version(): Promise<string> {
    const out = await this.run(["--version"]);
    return out.trim().replace(/^opencode\s+v?/i, "");
  }

  async listModels(): Promise<ModelInfo[]> {
    const out = await this.run(["models"]);
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^[^/\s]+\/\S+$/.test(l))
      .map((ref) => ({
        ref,
        name: ref,
        enabled: true,
        inputPerMTok: null,
        outputPerMTok: null,
        cacheReadPerMTok: null,
        cacheWritePerMTok: null,
      }));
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

  async createSession(opts: CreateSessionOptions): Promise<SessionInfo> {
    const id = `ses_fanout${randomBytes(8).toString("hex")}`;
    const info: SessionInfo = {
      id,
      directory: opts.directory,
      busy: false,
      outcome: null,
      costUsd: 0,
      tokens: { ...ZERO_TOKENS },
      model: opts.model,
      agent: opts.agent ?? null,
    };
    this.sessions.set(id, { info, title: opts.title, proc: null, lastText: null });
    return { ...info };
  }

  private require(sessionId: string): CliSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`unknown session ${sessionId} (cli mode does not survive restarts)`);
    return s;
  }

  async getSession(sessionId: string): Promise<SessionInfo | null> {
    const s = this.sessions.get(sessionId);
    return s ? { ...s.info } : null;
  }

  async releaseDirectory(): Promise<void> {}

  async deleteSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s?.proc) await killTree(s.proc);
    this.sessions.delete(sessionId);
  }

  async prompt(sessionId: string, directory: string, text: string): Promise<void> {
    const s = this.require(sessionId);
    if (s.proc) throw new Error(`session ${sessionId} is already running`);
    const model = s.info.model as ModelRef;
    const args = [
      "run",
      "--session",
      sessionId,
      "--model",
      `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`,
      "--format",
      "json",
      "--title",
      s.title,
    ];
    if (s.info.agent) args.push("--agent", s.info.agent);

    let tempDir: string | null = null;
    if (text.length > MAX_INLINE_PROMPT) {
      tempDir = mkdtempSync(join(tmpdir(), "fanout-prompt-"));
      const file = join(tempDir, "task.md");
      writeFileSync(file, text);
      args.push("--file", file, "Read the attached task.md and carry out the task it describes.");
    } else {
      args.push(text);
    }

    const proc = Bun.spawn([...this.command, ...args], {
      cwd: directory,
      env: { ...process.env, ...this.opts.env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    });
    s.proc = proc;
    s.info.busy = true;
    s.info.outcome = null;
    this.emit({ type: "execution.started", sessionId });
    void this.follow(s, proc, tempDir);
  }

  private async follow(s: CliSession, proc: Subprocess, tempDir: string | null): Promise<void> {
    const sessionId = s.info.id;
    let error: string | undefined;
    const stderr = new Response(proc.stderr as ReadableStream).text();
    const decoder = new TextDecoder();
    let partial = "";
    const handle = (line: string) => {
      let j: Record<string, unknown>;
      try {
        j = JSON.parse(line);
      } catch {
        return;
      }
      const part = (j.part ?? {}) as Record<string, unknown>;
      switch (j.type) {
        case "tool_use":
          this.emit({
            type: "tool",
            sessionId,
            callId: String(part.callID ?? part.id ?? ""),
            name: String(part.tool ?? "unknown"),
            phase: "started",
          });
          break;
        case "step_finish": {
          const t = toTokenUsage(part.tokens as Parameters<typeof toTokenUsage>[0]);
          const sum = s.info.tokens;
          s.info.tokens = {
            input: sum.input + t.input,
            output: sum.output + t.output,
            reasoning: sum.reasoning + t.reasoning,
            cacheRead: sum.cacheRead + t.cacheRead,
            cacheWrite: sum.cacheWrite + t.cacheWrite,
          };
          s.info.costUsd += typeof part.cost === "number" ? part.cost : 0;
          this.emit({ type: "usage", sessionId, costUsd: s.info.costUsd, tokens: s.info.tokens });
          break;
        }
        case "text":
          if (typeof part.text === "string" && part.text) {
            s.lastText = part.text;
            this.emit({ type: "text", sessionId, text: part.text });
          }
          break;
        case "error": {
          const e = (j.error ?? {}) as Record<string, unknown>;
          error = typeof e.message === "string" ? e.message : "opencode run reported an error";
          break;
        }
      }
    };

    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      partial += decoder.decode(chunk, { stream: true });
      const lines = partial.split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) handle(line);
    }
    if (partial.trim()) handle(partial);
    const code = await proc.exited;
    const errText = (await stderr).trim();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });

    const killed = proc.signalCode !== null || s.info.outcome === "interrupted";
    s.proc = null;
    s.info.busy = false;
    if (killed) {
      s.info.outcome = "interrupted";
      this.emit({ type: "execution.ended", sessionId, outcome: "interrupted", reason: "user" });
    } else if (code === 0 && !error) {
      s.info.outcome = "succeeded";
      this.emit({ type: "execution.ended", sessionId, outcome: "succeeded" });
    } else {
      s.info.outcome = "failed";
      this.emit({
        type: "execution.ended",
        sessionId,
        outcome: "failed",
        error: error ?? (errText.split("\n").slice(-3).join("\n") || `exit code ${code}`),
      });
    }
  }

  async interrupt(sessionId: string): Promise<void> {
    const s = this.require(sessionId);
    if (!s.proc) return;
    s.info.outcome = "interrupted";
    await killTree(s.proc);
  }

  async switchAgent(sessionId: string, _directory: string, agent: string): Promise<void> {
    this.require(sessionId).info.agent = agent;
  }

  async lastAssistantText(sessionId: string): Promise<string | null> {
    return this.sessions.get(sessionId)?.lastText ?? null;
  }

  async pendingQuestions(): Promise<Question[]> {
    return [];
  }

  async answerQuestion(): Promise<void> {
    throw new Error("cli mode cannot answer questions; use attach or spawn mode");
  }

  async rejectPermission(): Promise<void> {
    throw new Error("cli mode has no permission requests");
  }
}
