import type {
  AnswerInput,
  DispatchInput,
  ReviewInput,
  TaskResultView,
  TaskView,
  UsageReport,
  WaitInput,
} from "@fanout/shared";
import type { DaemonInfo } from "./state.ts";

export class DaemonRequestError extends Error {
  override name = "DaemonRequestError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class DaemonClient {
  constructor(
    readonly url: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  static from(info: Pick<DaemonInfo, "url" | "token">): DaemonClient {
    return new DaemonClient(info.url, info.token);
  }

  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await this.fetchImpl(`${this.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      throw new DaemonRequestError(res.status, "invalid_response", text.slice(0, 200));
    }
    if (!res.ok) {
      const err = (data as { error?: { code?: string; message?: string } })?.error;
      throw new DaemonRequestError(
        res.status,
        err?.code ?? "error",
        err?.message ?? `${method} ${path} failed with ${res.status}`,
      );
    }
    return data as T;
  }

  health(signal?: AbortSignal) {
    return this.call<
      { ok: boolean; pid: number; projectRoot: string; version: string } & Record<string, unknown>
    >("GET", "/health", undefined, signal);
  }

  async dispatch(input: DispatchInput): Promise<TaskView> {
    return (await this.call<{ task: TaskView }>("POST", "/tasks", input)).task;
  }

  async dispatchMany(inputs: DispatchInput[]): Promise<TaskView[]> {
    return (await this.call<{ tasks: TaskView[] }>("POST", "/tasks", { tasks: inputs })).tasks;
  }

  async list(opts: { active?: boolean } = {}): Promise<TaskView[]> {
    return (
      await this.call<{ tasks: TaskView[] }>("GET", `/tasks${opts.active ? "?active=1" : ""}`)
    ).tasks;
  }

  async get(id: string): Promise<TaskView> {
    return (await this.call<{ task: TaskView }>("GET", `/tasks/${encodeURIComponent(id)}`)).task;
  }

  async usage(): Promise<UsageReport> {
    return this.call<UsageReport>("GET", "/usage");
  }

  async wait(input: WaitInput): Promise<TaskView[]> {
    return (await this.call<{ tasks: TaskView[] }>("POST", "/wait", input)).tasks;
  }

  result(id: string): Promise<TaskResultView> {
    return this.call<TaskResultView>("GET", `/tasks/${encodeURIComponent(id)}/result`);
  }

  async answer(id: string, input: AnswerInput): Promise<TaskView> {
    return (
      await this.call<{ task: TaskView }>("POST", `/tasks/${encodeURIComponent(id)}/answer`, input)
    ).task;
  }

  async review(id: string, input: ReviewInput): Promise<TaskView> {
    return (
      await this.call<{ task: TaskView }>("POST", `/tasks/${encodeURIComponent(id)}/review`, input)
    ).task;
  }

  async cancel(id: string, reason?: string): Promise<TaskView> {
    return (
      await this.call<{ task: TaskView }>("POST", `/tasks/${encodeURIComponent(id)}/cancel`, {
        reason,
      })
    ).task;
  }

  async shutdown(): Promise<void> {
    await this.call("POST", "/shutdown");
  }
}
