import { timingSafeEqual } from "node:crypto";
import { EngineError, type Store, type TaskEngine } from "@fanout/core";
import { DispatchInput } from "@fanout/shared";
import type { Server } from "bun";

export interface DaemonServerOptions {
  engine: TaskEngine;
  store: Store;
  token: string;
  port?: number;
  health: () => Record<string, unknown>;
  onShutdown: () => void;
}

const HEARTBEAT_MS = 15_000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    return json({ error: { code: err.code, message: err.message } }, err.status);
  }
  if (err instanceof EngineError) {
    const status = { invalid: 400, not_found: 404, conflict: 409, budget: 409 }[err.code];
    return json({ error: { code: err.code, message: err.message } }, status);
  }
  console.error("fanout daemon: request failed:", err);
  return json({ error: { code: "internal", message: (err as Error).message } }, 500);
}

function sameToken(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function body(req: Request): Promise<unknown> {
  const text = await req.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid", "request body is not valid JSON");
  }
}

export function startDaemonServer(opts: DaemonServerOptions): Server<undefined> {
  const { engine, store } = opts;
  const encoder = new TextEncoder();

  function events(url: URL, signal: AbortSignal): Response {
    const after = Number(url.searchParams.get("after") ?? 0) || 0;
    const taskId = url.searchParams.get("task") ?? undefined;
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (chunk: string) => {
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            cleanup();
          }
        };
        let last = after;
        const forward = (e: { seq: number; taskId: string | null }) => {
          if (e.seq <= last || (taskId && e.taskId !== taskId)) return;
          last = e.seq;
          send(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
        };
        // Subscribe first, then replay, so nothing recorded in between is lost.
        const off = store.bus.subscribe(forward);
        for (;;) {
          const batch = store.events({ afterSeq: last, taskId, limit: 500 });
          for (const e of batch) forward(e);
          if (batch.length < 500) break;
        }
        const heartbeat = setInterval(() => send(": keep-alive\n\n"), HEARTBEAT_MS);
        cleanup = () => {
          off();
          clearInterval(heartbeat);
        };
        signal.addEventListener("abort", () => {
          cleanup();
          try {
            controller.close();
          } catch {}
        });
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  }

  async function route(req: Request, url: URL): Promise<Response> {
    const { pathname: path } = url;
    const method = req.method;

    if (method === "GET" && path === "/health") return json(opts.health());
    if (method === "GET" && path === "/events") return events(url, req.signal);
    if (method === "POST" && path === "/shutdown") {
      setTimeout(opts.onShutdown, 10);
      return json({ ok: true }, 202);
    }

    if (path === "/tasks") {
      if (method === "GET") {
        return json({ tasks: engine.list({ active: url.searchParams.get("active") === "1" }) });
      }
      if (method === "POST") {
        const input = (await body(req)) as { tasks?: unknown };
        if (Array.isArray(input.tasks)) {
          const parsed = input.tasks.map((t, i) => {
            const r = DispatchInput.safeParse(t);
            if (!r.success) {
              throw new HttpError(400, "invalid", `tasks[${i}]: ${r.error.issues[0]?.message}`);
            }
            return t;
          });
          const tasks = [];
          for (const t of parsed) tasks.push(await engine.dispatch(t));
          return json({ tasks }, 201);
        }
        return json({ task: await engine.dispatch(input) }, 201);
      }
    }

    if (method === "GET" && path === "/usage") return json(engine.usage());

    if (method === "POST" && path === "/wait") {
      return json({ tasks: await engine.wait(await body(req)) });
    }

    const m = path.match(/^\/tasks\/([^/]+)(?:\/(result|review|answer|cancel))?$/);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      const action = m[2];
      if (!action && method === "GET") return json({ task: engine.view(id) });
      if (action === "result" && method === "GET") return json(await engine.result(id));
      if (action === "review" && method === "POST") {
        return json({ task: await engine.review(id, await body(req)) });
      }
      if (action === "answer" && method === "POST") {
        return json({ task: await engine.answer(id, await body(req)) });
      }
      if (action === "cancel" && method === "POST") {
        const b = (await body(req)) as { reason?: string };
        return json({ task: await engine.cancel(id, b.reason) });
      }
    }
    throw new HttpError(404, "not_found", `no route for ${method} ${path}`);
  }

  return Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? 0,
    // Long polls (wait) and event streams stay open longer than Bun's default idle timeout.
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const header = req.headers.get("authorization");
      const given = header?.startsWith("Bearer ")
        ? header.slice(7)
        : // EventSource in a browser cannot set headers, so the event stream also takes ?token=.
          url.pathname === "/events"
          ? url.searchParams.get("token")
          : null;
      if (!sameToken(given, opts.token)) {
        return json({ error: { code: "unauthorized", message: "missing or wrong token" } }, 401);
      }
      try {
        return await route(req, url);
      } catch (err) {
        return errorResponse(err);
      }
    },
  });
}
