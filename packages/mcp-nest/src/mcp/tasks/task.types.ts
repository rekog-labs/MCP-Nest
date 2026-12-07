import type {
  InputRequests,
  InputResponses,
} from '@modelcontextprotocol/server';
import type { McpContext } from '../transport/mcp-context';

/**
 * The tasks extension of protocol revision `2026-07-28` (SEP-2663).
 *
 * A server that has it can answer a `tools/call` with a task handle
 * (`resultType: "task"`) instead of the result; the client then polls
 * `tasks/get`, answers input with `tasks/update` and stops the work with
 * `tasks/cancel`. See `docs/tasks.md`.
 */
export const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';

export type McpTaskStatus =
  | 'working'
  | 'input_required'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** The statuses after which a task never changes again. */
export const TERMINAL_TASK_STATUSES: ReadonlySet<McpTaskStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

/** The JSON-RPC error of a `failed` task. */
export interface McpTaskError {
  code: number;
  message: string;
  data?: unknown;
}

/**
 * @experimental See {@link McpTaskStore}.
 *
 * A task as a {@link McpTaskStore} keeps it: the fields of the spec plus what
 * the library needs to serve it from any replica. A store keeps the record as
 * it is given and does no logic of its own.
 */
export interface StoredTask {
  /** 32 random bytes, base64url. The id is a bearer token for a task with no owner. */
  taskId: string;
  /**
   * Who may read and change the task ({@link McpTasksOptions.taskOwner}).
   * `null`: the task was made with no user, and its id is the only key.
   */
  owner: string | null;
  status: McpTaskStatus;
  statusMessage?: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601: the last change a client can see. */
  lastUpdatedAt: string;
  /** From `createdAt`; `null` = no limit. */
  ttlMs: number | null;
  pollIntervalMs?: number;
  /** ISO 8601, from `createdAt` and `ttlMs`; `null` = never. A store may drop the task after it. */
  expiresAt: string | null;
  /** Compare-and-set counter: {@link McpTaskStore.update} raises it by one. */
  version: number;
  /** The tool the task runs, for logs and a host's own views. */
  toolName?: string;
  /** Outstanding input requests (status `input_required`). */
  inputRequests?: InputRequests;
  /** Answers that arrived by `tasks/update` and the work has not taken yet. */
  inputResponses?: InputResponses;
  /** Every input key the task ever asked: a key is never asked twice. */
  inputKeys?: string[];
  /** The `CallToolResult` of a `completed` task. */
  result?: Record<string, unknown>;
  /** The error of a `failed` task. */
  error?: McpTaskError;
  /**
   * ISO 8601: until when the process that runs the work holds it. It renews the
   * lease while it runs; a task that is not terminal and whose lease ran out is
   * `failed`, because the process stopped. `null`: no process holds the work
   * (a task that the host finishes itself).
   */
  leaseUntil: string | null;
}

/**
 * @experimental The TypeScript SDK has its own task runtime in review
 * (modelcontextprotocol/typescript-sdk#2782) with a `TaskStore` of another
 * shape. When the library moves onto it, a store written for this interface
 * may need changes.
 *
 * Where tasks live. Every replica of a server reads the same store, so any
 * replica can answer `tasks/*`. The library does all the logic; a store only
 * keeps rows. Check an implementation with {@link verifyTaskStore}.
 */
export interface McpTaskStore {
  /**
   * Store a new task. Resolve only when the task is durable: the spec forbids
   * answering with a task handle before a `tasks/get` of it would find it.
   * Reject when the id exists.
   */
  create(task: StoredTask): Promise<void>;
  /** The task, or `undefined` when there is none (also after the store dropped an expired one). */
  get(taskId: string): Promise<StoredTask | undefined>;
  /**
   * Compare and set: apply `change` only when the stored `version` is
   * `expectedVersion`, set `version` to `expectedVersion + 1`, and return the
   * new record. `undefined`: no such task, or another writer changed it first;
   * the library reads it again.
   */
  update(
    taskId: string,
    change: Partial<Omit<StoredTask, 'taskId' | 'version'>>,
    expectedVersion: number,
  ): Promise<StoredTask | undefined>;
  /** Remove a task (an expired one). No error when there is none. */
  delete(taskId: string): Promise<void>;
}

/**
 * Which task store a server uses, the shape of `McpAuthModule`'s store option.
 * `memory` (the default) is for one process: tasks are lost at a restart and
 * another replica does not see them.
 */
export type McpTaskStoreOption =
  | { type: 'memory' }
  | { type: 'custom'; store: McpTaskStore };

/** `McpServerOptions.tasks`. */
export interface McpTasksOptions {
  /** Default `{ type: 'memory' }`. A store that needs DI: `strategy.setTaskStore()` before `listen`. */
  store?: McpTaskStoreOption;
  /**
   * The owner of a new task, from the caller. Every `tasks/*` call is checked
   * against it, and another owner's task is "not found".
   *
   * Default: the user's `sub`, else its `id`; no user = no owner. A user with
   * neither is refused a task rather than given one that anyone may read.
   */
  taskOwner?: (context: McpContext) => string | null | undefined;
  /** Defaults for a task whose tool names none. */
  defaults?: {
    /** Default one hour. `null` = no limit. */
    ttlMs?: number | null;
    /** Default 1000. */
    pollIntervalMs?: number;
  };
  /**
   * How long the process that runs a task holds it without renewing (default
   * 30 s). It renews every third of this, and checks the store for a cancel or
   * new input at most every `pollIntervalMs` (and at least every third of
   * this). A replica that stops loses its tasks to `failed` after this time.
   */
  leaseMs?: number;
}

/** Whether a tool needs a client that has the extension. */
export type McpTaskSupport = 'optional' | 'required';

/** The option `task` of `@Tool` and of `registerTool()`. */
export interface ToolTaskOptions {
  /**
   * `optional` (default): a task for a client that declared the extension, a
   * plain call for any other. `required`: `-32021` for any other client,
   * before the handler runs.
   */
  support?: McpTaskSupport;
  /** Overrides `McpServerOptions.tasks.defaults.ttlMs`. */
  ttlMs?: number | null;
  /** Overrides `McpServerOptions.tasks.defaults.pollIntervalMs`. */
  pollIntervalMs?: number;
  /**
   * The handler decides itself whether and when the call becomes a task, with
   * `McpContext.runAsTask()` or `McpContext.createTask()` (for example after a
   * multi round trip that asks the person first). `support` still applies.
   */
  manual?: boolean;
}

/** Options of one task, for `McpContext.runAsTask()` and `createTask()`. */
export interface McpTaskCreateOptions {
  ttlMs?: number | null;
  pollIntervalMs?: number;
  statusMessage?: string;
}

/**
 * What a handler that runs as a task gets as `McpContext.task`.
 */
export interface McpTaskHandle {
  readonly taskId: string;
  /** Aborted when the client cancels the task (or the store lost it). */
  readonly signal: AbortSignal;
  /** A text for the client about the state of the work. */
  setStatusMessage(message: string): Promise<void>;
  /**
   * Ask the client for input in the middle of the task: the task is
   * `input_required` with these requests until `tasks/update` brought an
   * answer for every key. Resolves with the answers, keyed as asked (read them
   * with `acceptedContent`, as in a multi round trip). A key is never asked
   * twice in one task. Rejects with `signal.reason` after a cancel.
   */
  input(requests: InputRequests): Promise<InputResponses>;
}

/** The wire form of a task handle that `tools/call` returns. */
export interface CreateTaskResult {
  resultType: 'task';
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  [key: string]: unknown;
}

/** A `tasks/*` call, as `McpStrategy.beforeTaskRequest()` sees it. */
export interface McpTaskRequest {
  method: 'tasks/get' | 'tasks/update' | 'tasks/cancel';
  taskId: string;
  /** The task, already checked against the caller. */
  task: StoredTask;
  /** `tasks/update` only. */
  inputResponses?: InputResponses;
}
