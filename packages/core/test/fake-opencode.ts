import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Server } from "bun";

// A stand-in for `opencode serve` (2.x API) covering the endpoints fanout uses. Payload shapes
// follow what a real 2.4.2 server sends. Each prompt runs a scripted behavior.

export interface FakeSession {
  id: string;
  directory: string;
  title: string;
  model: { providerID: string; id: string; variant?: string } | null;
  agent: string;
  permissions: unknown[] | null;
  metadata: Record<string, unknown> | null;
  busySince: number | null;
  idleAt: number | null;
  outcome: "succeeded" | "failed" | "interrupted" | null;
  cost: number;
  tokens: {
    input: number;
    output: number;
    reasoning: number;
    cache: { read: number; write: number };
  };
  prompts: string[];
  assistantTexts: string[];
  forms: Map<string, FakeForm>;
  abort: AbortController | null;
}

interface FakeForm {
  id: string;
  sessionID: string;
  title: string;
  metadata: Record<string, unknown>;
  fields: unknown[];
  resolve: (answer: Record<string, unknown>) => void;
}

export class Interrupted extends Error {}

export interface ScriptContext {
  session: FakeSession;
  prompt: string;
  signal: AbortSignal;
  writeFile(relPath: string, content: string): void;
  reply(text: string): void;
  tool(name: string): void;
  usage(costDelta: number, inputTokens?: number, outputTokens?: number): void;
  ask(question: string, options?: string[]): Promise<string>;
  permission(action: string, resources: string[]): Promise<string>;
  fail(message: string): never;
  hang(): Promise<never>;
}

export type Script = (ctx: ScriptContext) => Promise<void> | void;

export const scripts = {
  succeed:
    (file = "done.txt", content = "done\n"): Script =>
    (ctx) => {
      ctx.tool("write");
      ctx.writeFile(file, content);
      ctx.usage(0.002, 1200, 80);
      ctx.reply("DONE");
    },
  fail:
    (message = "provider error"): Script =>
    (ctx) => {
      ctx.usage(0.001, 500, 0);
      ctx.fail(message);
    },
  askThenWrite:
    (question = "Which color?", options = ["red", "blue"]): Script =>
    async (ctx) => {
      ctx.tool("question");
      const answer = await ctx.ask(question, options);
      ctx.writeFile("answer.txt", `${answer}\n`);
      ctx.usage(0.003, 2000, 120);
      ctx.reply(`Used ${answer}`);
    },
  hang: (): Script => (ctx) => ctx.hang(),
};

let counter = 0;
const nextId = (prefix: string) => `${prefix}_fake${(++counter).toString().padStart(6, "0")}`;

export interface FakeOpenCodeOptions {
  password?: string | null;
  version?: string;
  models?: { providerID: string; id: string; name?: string; input?: number; output?: number }[];
}

export class FakeOpenCode {
  readonly sessions = new Map<string, FakeSession>();
  /** Directories released through DELETE /api/debug/location, in order. */
  readonly disposedLocations: string[] = [];
  readonly requests: { method: string; path: string; body: unknown }[] = [];
  private queue: Script[] = [];
  defaultScript: Script = scripts.succeed();
  private streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private server: Server<undefined> | null = null;
  private readonly encoder = new TextEncoder();

  constructor(private readonly opts: FakeOpenCodeOptions = {}) {}

  get url(): string {
    if (!this.server) throw new Error("fake server not started");
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** Scripts run in order, one per prompt; afterwards defaultScript is used. */
  enqueue(...s: Script[]): this {
    this.queue.push(...s);
    return this;
  }

  start(): this {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (req) => this.handle(req),
    });
    return this;
  }

  async stop(): Promise<void> {
    this.dropConnections();
    for (const s of this.sessions.values()) s.abort?.abort();
    await this.server?.stop(true);
    this.server = null;
  }

  /** Closes every open event stream, as if the network blipped. */
  dropConnections(): void {
    for (const c of this.streams) {
      try {
        c.close();
      } catch {}
    }
    this.streams.clear();
  }

  get openStreams(): number {
    return this.streams.size;
  }

  emit(type: string, data: Record<string, unknown>, directory?: string): void {
    const event = {
      id: nextId("evt"),
      created: Date.now(),
      type,
      ...(directory ? { location: { directory } } : {}),
      data,
    };
    const chunk = this.encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
    for (const c of this.streams) {
      try {
        c.enqueue(chunk);
      } catch {
        this.streams.delete(c);
      }
    }
  }

  private json(body: unknown, status = 200): Response {
    return Response.json(body, { status });
  }

  private notFound(what: string): Response {
    return this.json({ _tag: "NotFoundError", message: `${what} not found` }, 404);
  }

  private sessionJson(s: FakeSession) {
    return {
      id: s.id,
      projectID: "fakeproject",
      ...(s.model ? { model: { variant: "default", ...s.model } } : {}),
      agent: s.agent,
      cost: s.cost,
      tokens: s.tokens,
      ...(s.outcome ? { outcome: s.outcome } : {}),
      time: {
        created: 0,
        updated: Date.now(),
        ...(s.busySince ? { busy: s.busySince } : {}),
        ...(s.idleAt ? { idle: s.idleAt } : {}),
      },
      title: s.title,
      ...(s.metadata ? { metadata: s.metadata } : {}),
      ...(s.permissions ? { permissions: s.permissions } : {}),
      location: { directory: s.directory },
    };
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    const body =
      req.method === "GET" || req.method === "DELETE"
        ? undefined
        : await req.json().catch(() => undefined);
    this.requests.push({ method: req.method, path, body });

    if (this.opts.password !== null && this.opts.password !== undefined) {
      const expected = `Basic ${btoa(`opencode:${this.opts.password}`)}`;
      if (req.headers.get("authorization") !== expected) {
        return this.json({ _tag: "UnauthorizedError", message: "Authentication required" }, 401);
      }
    }

    if (path === "/api/info")
      return this.json({ version: this.opts.version ?? "2.4.2", pid: process.pid });
    if (path === "/api/event") return this.eventStream();
    if (path === "/api/debug/location" && req.method === "DELETE") {
      this.disposedLocations.push(url.searchParams.get("location[directory]") ?? "");
      return new Response(null, { status: 204 });
    }
    if (path === "/api/model") {
      const models = this.opts.models ?? [
        {
          providerID: "opencode-go",
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          input: 0.15,
          output: 0.6,
        },
        { providerID: "opencode-go", id: "glm-5.4", name: "GLM-5.4", input: 1.4, output: 4.4 },
      ];
      return this.json({
        location: { directory: "/" },
        data: models.map((m) => ({
          id: m.id,
          providerID: m.providerID,
          name: m.name ?? m.id,
          enabled: true,
          cost: [
            // A long-context tier listed first, as OpenCode may; clients must pick the base entry.
            {
              tier: { type: "context", size: 200_000 },
              input: (m.input ?? 0) * 2,
              output: (m.output ?? 0) * 2,
              cache: { read: 0, write: 0 },
            },
            {
              input: m.input ?? 0,
              output: m.output ?? 0,
              cache: { read: (m.input ?? 0) / 10, write: m.input ?? 0 },
            },
          ],
        })),
      });
    }
    if (path === "/api/session" && req.method === "POST") {
      const b = (body ?? {}) as {
        id?: string;
        title?: string;
        agent?: string | null;
        model?: FakeSession["model"];
        location?: { directory?: string } | null;
        permissions?: unknown[] | null;
        metadata?: Record<string, unknown> | null;
      };
      const id = b.id ?? nextId("ses");
      const existing = this.sessions.get(id);
      if (existing) return this.json({ data: this.sessionJson(existing) });
      const s: FakeSession = {
        id,
        directory:
          b.location?.directory ?? url.searchParams.get("location[directory]") ?? process.cwd(),
        title: b.title ?? "",
        model: b.model ?? null,
        agent: b.agent ?? "build",
        permissions: b.permissions ?? null,
        metadata: b.metadata ?? null,
        busySince: null,
        idleAt: null,
        outcome: null,
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        prompts: [],
        assistantTexts: [],
        forms: new Map(),
        abort: null,
      };
      this.sessions.set(id, s);
      this.emit("session.created", { sessionID: id }, s.directory);
      return this.json({ data: this.sessionJson(s) });
    }

    const m = path.match(/^\/api\/session\/([^/]+)(?:\/(.*))?$/);
    if (!m) return this.notFound(path);
    const session = this.sessions.get(m[1]!);
    if (!session) return this.notFound(`session ${m[1]}`);
    const rest = m[2] ?? "";

    if (rest === "" && req.method === "GET") return this.json({ data: this.sessionJson(session) });
    if (rest === "" && req.method === "DELETE") {
      session.abort?.abort();
      this.sessions.delete(session.id);
      return new Response(null, { status: 204 });
    }
    if (rest === "prompt" && req.method === "POST") {
      const text = String((body as { text?: string })?.text ?? "");
      session.prompts.push(text);
      void this.run(session, text);
      return this.json({
        data: {
          id: nextId("msg"),
          sessionID: session.id,
          time: { created: Date.now() },
          type: "user",
          payload: { text },
          delivery: "queue",
        },
      });
    }
    if (rest === "interrupt" && req.method === "POST") {
      const was = session.abort !== null;
      session.abort?.abort();
      return this.json({ interrupted: was });
    }
    if (rest === "agent" && req.method === "POST") {
      session.agent = String((body as { agent?: string })?.agent);
      return new Response(null, { status: 204 });
    }
    if (rest === "message" && req.method === "GET") {
      const data = [...session.assistantTexts].reverse().map((text) => ({
        id: nextId("msg"),
        type: "assistant",
        content: [{ type: "text", text }],
      }));
      return this.json({ data, cursor: { previous: null, next: null } });
    }
    if (rest === "form" && req.method === "GET") {
      const data = [...session.forms.values()].map(({ resolve: _r, ...f }) => f);
      return this.json({ data });
    }
    const formReply = rest.match(/^form\/([^/]+)\/reply$/);
    if (formReply && req.method === "POST") {
      const form = session.forms.get(formReply[1]!);
      if (!form) return this.notFound(`form ${formReply[1]}`);
      const answer = ((body as { answer?: Record<string, unknown> })?.answer ?? {}) as Record<
        string,
        unknown
      >;
      session.forms.delete(form.id);
      this.emit("form.replied", { id: form.id, sessionID: session.id, answer }, session.directory);
      form.resolve(answer);
      return new Response(null, { status: 204 });
    }
    const permReply = rest.match(/^permission\/([^/]+)\/reply$/);
    if (permReply && req.method === "POST") {
      const form = session.forms.get(permReply[1]!);
      if (!form) return this.notFound(`permission ${permReply[1]}`);
      session.forms.delete(form.id);
      form.resolve((body ?? {}) as Record<string, unknown>);
      return new Response(null, { status: 204 });
    }
    return this.notFound(`${req.method} ${path}`);
  }

  private eventStream(): Response {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => {
        ctrl = c;
        this.streams.add(c);
        c.enqueue(
          this.encoder.encode(
            `data: ${JSON.stringify({ id: nextId("evt"), type: "server.connected", data: {} })}\n\n`,
          ),
        );
      },
      cancel: () => {
        this.streams.delete(ctrl);
      },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  }

  private async run(s: FakeSession, prompt: string): Promise<void> {
    const script = this.queue.shift() ?? this.defaultScript;
    const abort = new AbortController();
    s.abort = abort;
    s.busySince = Date.now();
    s.outcome = null;
    const dir = s.directory;
    this.emit("session.execution.started", { sessionID: s.id });

    const ctx: ScriptContext = {
      session: s,
      prompt,
      signal: abort.signal,
      writeFile: (rel, content) => {
        const full = join(s.directory, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      },
      reply: (text) => {
        s.assistantTexts.push(text);
        this.emit(
          "session.text.ended",
          { sessionID: s.id, assistantMessageID: nextId("msg"), ordinal: 0, text },
          dir,
        );
      },
      tool: (name) => {
        const callId = nextId("call");
        this.emit("session.tool.input.started", { sessionID: s.id, id: callId, name }, dir);
        this.emit("session.tool.success", { sessionID: s.id, id: callId, content: [] }, dir);
      },
      usage: (delta, input = 0, output = 0) => {
        s.cost += delta;
        s.tokens.input += input;
        s.tokens.output += output;
        this.emit("session.usage.updated", { sessionID: s.id, cost: s.cost, tokens: s.tokens });
      },
      ask: (question, options) =>
        new Promise<string>((resolve, reject) => {
          const id = nextId("frm");
          const form: FakeForm = {
            id,
            sessionID: s.id,
            title: "Questions",
            metadata: { kind: "question" },
            fields: [
              {
                key: "q0",
                title: question,
                description: question,
                type: "string",
                ...(options ? { options: options.map((o) => ({ value: o, label: o })) } : {}),
                custom: true,
              },
            ],
            resolve: (answer) => resolve(String(answer.q0 ?? "")),
          };
          s.forms.set(id, form);
          abort.signal.addEventListener("abort", () => reject(new Interrupted()));
          const { resolve: _r, ...payload } = form;
          this.emit("form.created", { form: payload }, dir);
        }),
      permission: (action, resources) =>
        new Promise<string>((resolve, reject) => {
          const id = nextId("per");
          s.forms.set(id, {
            id,
            sessionID: s.id,
            title: "permission",
            metadata: {},
            fields: [],
            resolve: (reply) => resolve(String(reply.decision ?? "")),
          });
          abort.signal.addEventListener("abort", () => reject(new Interrupted()));
          this.emit("permission.asked", { id, sessionID: s.id, action, resources }, dir);
        }),
      fail: (message) => {
        throw new Error(message);
      },
      hang: () =>
        new Promise<never>((_, reject) => {
          abort.signal.addEventListener("abort", () => reject(new Interrupted()));
        }),
    };

    try {
      await script(ctx);
      if (abort.signal.aborted) throw new Interrupted();
      s.outcome = "succeeded";
      this.emit("session.execution.succeeded", { sessionID: s.id });
    } catch (err) {
      if (err instanceof Interrupted || abort.signal.aborted) {
        s.outcome = "interrupted";
        this.emit("session.execution.interrupted", { sessionID: s.id, reason: "user" });
      } else {
        s.outcome = "failed";
        this.emit("session.execution.failed", {
          sessionID: s.id,
          error: { type: "ProviderError", message: (err as Error).message },
        });
      }
    } finally {
      s.idleAt = Date.now() + 1;
      s.abort = null;
    }
  }
}
