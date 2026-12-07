import type { TokenUsage } from "@fanout/shared";

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export function parseModelRef(ref: string, variant?: string): ModelRef {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) throw new Error(`invalid model reference '${ref}'`);
  const out: ModelRef = { providerID: ref.slice(0, slash), id: ref.slice(slash + 1) };
  if (variant) out.variant = variant;
  return out;
}

export interface ModelInfo {
  ref: string;
  name: string;
  enabled: boolean;
  /** USD per million tokens, when OpenCode knows the price. */
  inputPerMTok: number | null;
  outputPerMTok: number | null;
  cacheReadPerMTok: number | null;
  cacheWritePerMTok: number | null;
}

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

export type SessionOutcome = "succeeded" | "failed" | "interrupted";

export interface SessionInfo {
  id: string;
  directory: string;
  busy: boolean;
  outcome: SessionOutcome | null;
  costUsd: number;
  tokens: TokenUsage;
  model: ModelRef | null;
  agent: string | null;
}

export interface QuestionField {
  key: string;
  title: string;
  description: string | null;
  options: string[];
  allowsCustom: boolean;
}

export interface Question {
  formId: string;
  sessionId: string;
  fields: QuestionField[];
}

export type FormAnswer = Record<string, string | number | boolean | string[]>;

export type WorkerEvent =
  | { type: "connection"; state: "up" | "down"; error?: string }
  | { type: "execution.started"; sessionId: string }
  | {
      type: "execution.ended";
      sessionId: string;
      outcome: SessionOutcome;
      error?: string;
      reason?: string;
    }
  | { type: "question"; sessionId: string; question: Question }
  | { type: "question.closed"; sessionId: string; formId: string }
  | {
      type: "permission";
      sessionId: string;
      requestId: string;
      action: string;
      resources: string[];
    }
  | { type: "usage"; sessionId: string; costUsd: number; tokens: TokenUsage }
  | { type: "tool"; sessionId: string; callId: string; name: string; phase: "started" }
  | { type: "tool"; sessionId: string; callId: string; phase: "succeeded" | "failed" }
  | { type: "text"; sessionId: string; text: string };

export interface CreateSessionOptions {
  directory: string;
  model: ModelRef;
  title: string;
  agent?: string;
  permissions?: PermissionRule[];
  metadata?: Record<string, unknown>;
}

export interface BackendCapabilities {
  /** Live event stream (tool calls, usage, completion). */
  events: boolean;
  /** Native question forms that pause the session until answered. */
  questions: boolean;
  /** Per-session permission rules enforced by OpenCode. */
  permissions: boolean;
}

/**
 * Everything fanout needs from OpenCode. Version differences in OpenCode's API stay behind
 * this interface; the rest of the code never talks to OpenCode directly.
 */
export interface WorkerBackend {
  readonly mode: "attach" | "spawn" | "cli";
  readonly capabilities: BackendCapabilities;
  /** URL a user can open in the OpenCode TUI or web UI, when there is one. */
  readonly url: string | null;

  start(): Promise<void>;
  stop(): Promise<void>;
  version(): Promise<string>;
  listModels(): Promise<ModelInfo[]>;

  createSession(opts: CreateSessionOptions): Promise<SessionInfo>;
  getSession(sessionId: string, directory: string): Promise<SessionInfo | null>;
  deleteSession(sessionId: string, directory: string): Promise<void>;
  /**
   * Best effort: asks OpenCode to stop what it runs in a directory, so the directory can be
   * deleted on Windows. Never throws.
   */
  releaseDirectory(directory: string): Promise<void>;
  prompt(sessionId: string, directory: string, text: string): Promise<void>;
  interrupt(sessionId: string, directory: string): Promise<void>;
  switchAgent(sessionId: string, directory: string, agent: string): Promise<void>;
  lastAssistantText(sessionId: string, directory: string): Promise<string | null>;

  pendingQuestions(sessionId: string, directory: string): Promise<Question[]>;
  answerQuestion(
    sessionId: string,
    directory: string,
    formId: string,
    answer: FormAnswer,
  ): Promise<void>;
  rejectPermission(
    sessionId: string,
    directory: string,
    requestId: string,
    message: string,
  ): Promise<void>;

  subscribe(listener: (event: WorkerEvent) => void): () => void;
}
