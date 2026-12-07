import type { TokenUsage } from "@fanout/shared";
import { z } from "zod";
import type {
  CreateSessionOptions,
  FormAnswer,
  ModelInfo,
  Question,
  SessionInfo,
  WorkerEvent,
} from "./types.ts";

// Response shapes for the OpenCode 2.x HTTP API (`/api/*`). Only fields fanout reads are
// declared, and unknown fields are allowed, so additive API changes do not break parsing.

const Tokens = z.looseObject({
  input: z.number(),
  output: z.number(),
  reasoning: z.number().default(0),
  cache: z.looseObject({ read: z.number(), write: z.number() }).default({ read: 0, write: 0 }),
});

const ModelRefSchema = z.looseObject({
  id: z.string(),
  providerID: z.string(),
  variant: z.string().optional(),
});

const SessionSchema = z.looseObject({
  id: z.string(),
  cost: z.number().default(0),
  tokens: Tokens.optional(),
  outcome: z.enum(["succeeded", "failed", "interrupted"]).optional(),
  model: ModelRefSchema.optional(),
  agent: z.string().optional(),
  time: z.looseObject({ busy: z.number().optional(), idle: z.number().optional() }),
  location: z.looseObject({ directory: z.string() }),
});

const ModelSchema = z.looseObject({
  id: z.string(),
  providerID: z.string(),
  name: z.string().default(""),
  enabled: z.boolean().default(true),
  cost: z
    .array(
      z.looseObject({
        input: z.number(),
        output: z.number(),
        cache: z.looseObject({ read: z.number(), write: z.number() }).optional(),
        tier: z.unknown().optional(),
      }),
    )
    .default([]),
});

const FormField = z.looseObject({
  key: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  options: z.array(z.looseObject({ value: z.string(), label: z.string().optional() })).optional(),
  custom: z.boolean().optional(),
});

const FormSchema = z.looseObject({
  id: z.string(),
  sessionID: z.string(),
  metadata: z.looseObject({ kind: z.string().optional() }).optional(),
  fields: z.array(FormField),
});

const MessageSchema = z.looseObject({
  type: z.string(),
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).optional(),
});

const data = <T extends z.ZodType>(schema: T) => z.looseObject({ data: schema });

export class OpenCodeError extends Error {
  override name = "OpenCodeError";
  constructor(
    readonly status: number,
    readonly tag: string | null,
    message: string,
  ) {
    super(message);
  }
}

export function toTokenUsage(t: z.infer<typeof Tokens> | undefined): TokenUsage {
  return {
    input: t?.input ?? 0,
    output: t?.output ?? 0,
    reasoning: t?.reasoning ?? 0,
    cacheRead: t?.cache.read ?? 0,
    cacheWrite: t?.cache.write ?? 0,
  };
}

function toSessionInfo(s: z.infer<typeof SessionSchema>): SessionInfo {
  const { busy, idle } = s.time;
  return {
    id: s.id,
    directory: s.location.directory,
    busy: busy !== undefined && (idle === undefined || idle < busy),
    outcome: s.outcome ?? null,
    costUsd: s.cost,
    tokens: toTokenUsage(s.tokens),
    model: s.model ? { providerID: s.model.providerID, id: s.model.id } : null,
    agent: s.agent ?? null,
  };
}

function toQuestion(f: z.infer<typeof FormSchema>): Question {
  return {
    formId: f.id,
    sessionId: f.sessionID,
    fields: f.fields.map((field) => ({
      key: field.key,
      title: field.title ?? field.key,
      description: field.description ?? null,
      options: (field.options ?? []).map((o) => o.value),
      allowsCustom: field.custom ?? field.options === undefined,
    })),
  };
}

export interface ClientOptions {
  baseUrl: string;
  username: string;
  password: string | null;
  fetch?: typeof fetch;
}

interface RequestOptions {
  directory?: string;
  query?: Record<string, string>;
  body?: unknown;
}

export class OpenCodeClient {
  readonly baseUrl: string;
  private readonly auth: string | null;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.auth = opts.password ? `Basic ${btoa(`${opts.username}:${opts.password}`)}` : null;
    this.fetchImpl = opts.fetch ?? fetch;
  }

  private url(path: string, opts: RequestOptions): string {
    const url = new URL(this.baseUrl + path);
    if (opts.directory) url.searchParams.set("location[directory]", opts.directory);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    return url.toString();
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return this.auth ? { authorization: this.auth, ...extra } : extra;
  }

  async request<T extends z.ZodType>(
    method: string,
    path: string,
    schema: T | null,
    opts: RequestOptions = {},
  ): Promise<z.infer<T>> {
    const res = await this.fetchImpl(this.url(path, opts), {
      method,
      headers: this.headers(opts.body === undefined ? {} : { "content-type": "application/json" }),
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    if (!res.ok) {
      let tag: string | null = null;
      let message = text.slice(0, 500) || res.statusText;
      try {
        const body = JSON.parse(text) as { _tag?: string; message?: string };
        tag = body._tag ?? null;
        message = body.message ?? message;
      } catch {}
      throw new OpenCodeError(res.status, tag, `${method} ${path} -> ${res.status}: ${message}`);
    }
    if (!schema) return undefined as z.infer<T>;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new OpenCodeError(res.status, null, `${method} ${path}: response is not JSON`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new OpenCodeError(
        res.status,
        "UnexpectedResponse",
        `${method} ${path}: unexpected response shape (${parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ")}). The installed OpenCode version may not be supported.`,
      );
    }
    return parsed.data;
  }

  async version(): Promise<string> {
    const r = await this.request("GET", "/api/info", z.looseObject({ version: z.string() }));
    return r.version;
  }

  async listModels(): Promise<ModelInfo[]> {
    const r = await this.request("GET", "/api/model", data(z.array(ModelSchema)));
    return r.data.map((m) => {
      // Entries with a tier apply above a context size; the untiered one is the base price.
      const cost = m.cost.find((c) => c.tier === undefined) ?? m.cost[0];
      return {
        ref: `${m.providerID}/${m.id}`,
        name: m.name,
        enabled: m.enabled,
        inputPerMTok: cost?.input ?? null,
        outputPerMTok: cost?.output ?? null,
        cacheReadPerMTok: cost?.cache?.read ?? null,
        cacheWritePerMTok: cost?.cache?.write ?? null,
      };
    });
  }

  async createSession(opts: CreateSessionOptions): Promise<SessionInfo> {
    const r = await this.request("POST", "/api/session", data(SessionSchema), {
      directory: opts.directory,
      body: {
        title: opts.title,
        model: opts.model,
        agent: opts.agent ?? null,
        location: { directory: opts.directory },
        permissions: opts.permissions ?? null,
        metadata: opts.metadata ?? null,
      },
    });
    return toSessionInfo(r.data);
  }

  async getSession(sessionId: string, directory: string): Promise<SessionInfo | null> {
    try {
      const r = await this.request("GET", `/api/session/${sessionId}`, data(SessionSchema), {
        directory,
      });
      return toSessionInfo(r.data);
    } catch (err) {
      if (err instanceof OpenCodeError && err.status === 404) return null;
      throw err;
    }
  }

  async deleteSession(sessionId: string, directory: string): Promise<void> {
    try {
      await this.request("DELETE", `/api/session/${sessionId}`, null, { directory });
    } catch (err) {
      if (!(err instanceof OpenCodeError && err.status === 404)) throw err;
    }
  }

  /** Stops what OpenCode runs for a directory (file watchers, language servers). */
  async disposeLocation(directory: string): Promise<void> {
    await this.request("DELETE", "/api/debug/location", null, { directory });
  }

  async prompt(sessionId: string, directory: string, text: string): Promise<void> {
    await this.request("POST", `/api/session/${sessionId}/prompt`, null, {
      directory,
      body: { text },
    });
  }

  async interrupt(sessionId: string, directory: string): Promise<void> {
    await this.request("POST", `/api/session/${sessionId}/interrupt`, null, { directory });
  }

  async switchAgent(sessionId: string, directory: string, agent: string): Promise<void> {
    await this.request("POST", `/api/session/${sessionId}/agent`, null, {
      directory,
      body: { agent },
    });
  }

  async lastAssistantText(sessionId: string, directory: string): Promise<string | null> {
    const r = await this.request(
      "GET",
      `/api/session/${sessionId}/message`,
      data(z.array(MessageSchema)),
      { directory, query: { type: "assistant", order: "desc", limit: "10" } },
    );
    for (const msg of r.data) {
      const text = (msg.content ?? [])
        .filter((c) => c.type === "text" && c.text)
        .map((c) => c.text)
        .join("\n")
        .trim();
      if (text) return text;
    }
    return null;
  }

  async pendingQuestions(sessionId: string, directory: string): Promise<Question[]> {
    const r = await this.request(
      "GET",
      `/api/session/${sessionId}/form`,
      data(z.array(FormSchema)),
      { directory },
    );
    return r.data.map(toQuestion);
  }

  async answerQuestion(
    sessionId: string,
    directory: string,
    formId: string,
    answer: FormAnswer,
  ): Promise<void> {
    await this.request("POST", `/api/session/${sessionId}/form/${formId}/reply`, null, {
      directory,
      body: { answer },
    });
  }

  async rejectPermission(
    sessionId: string,
    directory: string,
    requestId: string,
    message: string,
  ): Promise<void> {
    await this.request("POST", `/api/session/${sessionId}/permission/${requestId}/reply`, null, {
      directory,
      body: { decision: "reject", message },
    });
  }

  /** Opens the server-wide event stream. Yields raw event objects until the signal aborts. */
  async *rawEvents(signal: AbortSignal): AsyncGenerator<Record<string, unknown>> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/event`, {
      headers: this.headers({ accept: "text/event-stream" }),
      signal,
    });
    if (!res.ok || !res.body) {
      throw new OpenCodeError(res.status, null, `GET /api/event -> ${res.status}`);
    }
    for await (const data of sseData(res.body)) {
      try {
        yield JSON.parse(data) as Record<string, unknown>;
      } catch {}
    }
  }
}

/** Minimal SSE reader: yields the joined `data:` payload of each event. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true }).replaceAll("\r\n", "\n");
    let end = buffer.indexOf("\n\n");
    while (end >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const lines = block.split("\n").filter((l) => l.startsWith("data:"));
      if (lines.length) {
        yield lines.map((l) => l.slice(l.startsWith("data: ") ? 6 : 5)).join("\n");
      }
      end = buffer.indexOf("\n\n");
    }
  }
}

const RawEvent = z.looseObject({ type: z.string(), data: z.unknown() });

const asRecord = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};

/** Maps one raw OpenCode event to fanout's event vocabulary, or null if fanout ignores it. */
export function mapEvent(raw: unknown): WorkerEvent | null {
  const parsed = RawEvent.safeParse(raw);
  if (!parsed.success) return null;
  const { type } = parsed.data;
  const d = asRecord(parsed.data.data);
  const sessionId = typeof d.sessionID === "string" ? d.sessionID : "";

  switch (type) {
    case "session.execution.started":
      return { type: "execution.started", sessionId };
    case "session.execution.succeeded":
      return { type: "execution.ended", sessionId, outcome: "succeeded" };
    case "session.execution.failed": {
      const err = asRecord(d.error);
      const message = typeof err.message === "string" ? err.message : "execution failed";
      return { type: "execution.ended", sessionId, outcome: "failed", error: message };
    }
    case "session.execution.interrupted":
      return {
        type: "execution.ended",
        sessionId,
        outcome: "interrupted",
        reason: typeof d.reason === "string" ? d.reason : "unknown",
      };
    case "session.usage.updated":
      return {
        type: "usage",
        sessionId,
        costUsd: typeof d.cost === "number" ? d.cost : 0,
        tokens: toTokenUsage(Tokens.safeParse(d.tokens).data),
      };
    case "session.tool.input.started":
      return {
        type: "tool",
        sessionId,
        callId: String(d.id ?? ""),
        name: String(d.name ?? "unknown"),
        phase: "started",
      };
    case "session.tool.success":
    case "session.tool.failed":
      return {
        type: "tool",
        sessionId,
        callId: String(d.id ?? ""),
        phase: type === "session.tool.success" ? "succeeded" : "failed",
      };
    case "session.text.ended":
      return typeof d.text === "string" && d.text
        ? { type: "text", sessionId, text: d.text }
        : null;
    case "form.created": {
      const form = FormSchema.safeParse(d.form);
      if (!form.success) return null;
      return { type: "question", sessionId: form.data.sessionID, question: toQuestion(form.data) };
    }
    case "form.replied":
    case "form.cancelled":
      return { type: "question.closed", sessionId, formId: String(d.id ?? "") };
    case "permission.asked":
      return {
        type: "permission",
        sessionId,
        requestId: String(d.id ?? ""),
        action: String(d.action ?? ""),
        resources: Array.isArray(d.resources) ? d.resources.map(String) : [],
      };
    default:
      return null;
  }
}
