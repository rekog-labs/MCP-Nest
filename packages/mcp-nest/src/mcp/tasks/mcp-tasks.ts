import { Logger } from '@nestjs/common';
import {
  InputRequests,
  InputResponses,
  ProtocolError,
  ProtocolErrorCode,
} from '@modelcontextprotocol/server';
import { randomBytes } from 'node:crypto';
import type { McpContext } from '../transport/mcp-context';
import { InMemoryTaskStore } from './in-memory-task.store';
import {
  CreateTaskResult,
  McpTaskError,
  McpTaskHandle,
  McpTasksOptions,
  McpTaskStore,
  StoredTask,
  TERMINAL_TASK_STATUSES,
} from './task.types';

/** How a task's work ended: a `CallToolResult`, or a JSON-RPC error. */
export type McpTaskOutcome =
  | { result: Record<string, unknown> }
  | { error: McpTaskError };

/** What {@link McpTasks.create} needs; the owner comes from {@link McpTasks.ownerOf}. */
export interface McpNewTask {
  owner: string | null;
  toolName?: string;
  ttlMs?: number | null;
  pollIntervalMs?: number;
  statusMessage?: string;
  /**
   * `true`: a process of this server runs the work and holds a lease on it
   * ({@link McpTasks.run}). `false` (default): the host finishes the task
   * itself with {@link McpTasks.complete} and friends, and nothing expires it
   * but its TTL.
   */
  held?: boolean;
}

type Change = Partial<Omit<StoredTask, 'taskId' | 'version'>>;

interface RunningTask {
  abort: AbortController;
  /** Wakes the work that waits for input. */
  waiters: Set<() => void>;
}

const DEFAULT_TTL_MS = 3_600_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_LEASE_MS = 30_000;
/** Compare-and-set rounds before a change gives up: only a storm of writers on one task gets there. */
const MAX_CAS_ROUNDS = 25;

const now = () => new Date().toISOString();
const isTerminal = (task: StoredTask) => TERMINAL_TASK_STATUSES.has(task.status);

/**
 * The task handles that {@link McpTasks.toCreateTaskResult} made. `tools/call`
 * passes only these through as a task: a plain tool whose data happens to
 * carry `resultType: 'task'` stays a plain result, as before tasks existed.
 */
const taskHandles = new WeakSet<object>();

/** Whether this value is a task handle that the library made. */
export function isTaskHandle(value: unknown): value is CreateTaskResult {
  return typeof value === 'object' && value !== null && taskHandles.has(value);
}

/** 32 random bytes: the spec requires ids that a third party cannot guess. */
export function newTaskId(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * @experimental The tasks API follows the extension as it is today. The
 * TypeScript SDK has its own task runtime in review
 * (modelcontextprotocol/typescript-sdk#2782), with a store of another shape;
 * when the library moves onto it, this API and {@link McpTaskStore} may change.
 *
 * The tasks of one server: every change of a task goes through here, so the
 * rules hold whoever makes it — the `tasks/*` handlers, a tool that runs as a
 * task, or the host that finishes a task itself.
 *
 * - A terminal task (`completed`, `failed`, `cancelled`) never changes again,
 *   so a result that arrives after a cancel is dropped.
 * - Every change is a compare-and-set on the store, so replicas that share a
 *   store cannot lose each other's writes.
 * - A task whose process stopped (its lease ran out) reads as `failed`.
 *
 * The strategy owns one (`McpStrategy.tasks`). To finish a task from another
 * provider, put it in DI: `{ provide: McpTasks, useValue: strategy.tasks }`.
 */
export class McpTasks {
  private store: McpTaskStore;
  private readonly running = new Map<string, RunningTask>();

  constructor(
    private readonly options: McpTasksOptions = {},
    private readonly logger: Logger = new Logger(McpTasks.name),
  ) {
    const store = options.store;
    this.store =
      store?.type === 'custom' ? store.store : new InMemoryTaskStore();
  }

  /** Swap the store, for one that needs DI. Call it before the server takes traffic. */
  setStore(store: McpTaskStore): void {
    this.store = store;
  }

  private get leaseMs(): number {
    return this.options.leaseMs ?? DEFAULT_LEASE_MS;
  }

  /**
   * The owner a new task of this caller gets ({@link McpTasksOptions.taskOwner}).
   * Throws when a user is there but names no one: a task that anyone may read
   * must not come from a signed-in caller by accident.
   */
  ownerOf(context: McpContext): string | null {
    if (this.options.taskOwner) return this.options.taskOwner(context) ?? null;
    const user = context.getUser();
    if (!user) return null;
    const id: unknown = user.sub ?? user.id;
    if (typeof id === 'string' && id !== '') return id;
    if (typeof id === 'number') return String(id);
    this.logger.error(
      'A task needs an owner, and the user has no `sub` or `id`. ' +
        'Set McpServerOptions.tasks.taskOwner.',
    );
    throw new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
  }

  // ---------------------------------------------------------------------------
  // The life of a task
  // ---------------------------------------------------------------------------

  /** Make a task. It is in the store when this resolves. */
  async create(input: McpNewTask): Promise<StoredTask> {
    const createdAt = now();
    const ttlMs =
      input.ttlMs !== undefined
        ? input.ttlMs
        : this.options.defaults?.ttlMs !== undefined
          ? this.options.defaults.ttlMs
          : DEFAULT_TTL_MS;
    const task: StoredTask = {
      taskId: newTaskId(),
      owner: input.owner,
      status: 'working',
      ...(input.statusMessage !== undefined && {
        statusMessage: input.statusMessage,
      }),
      createdAt,
      lastUpdatedAt: createdAt,
      ttlMs,
      pollIntervalMs:
        input.pollIntervalMs ??
        this.options.defaults?.pollIntervalMs ??
        DEFAULT_POLL_INTERVAL_MS,
      expiresAt:
        ttlMs === null
          ? null
          : new Date(Date.parse(createdAt) + ttlMs).toISOString(),
      version: 0,
      ...(input.toolName !== undefined && { toolName: input.toolName }),
      leaseUntil: input.held ? this.leaseFromNow() : null,
    };
    await this.store.create(task);
    return task;
  }

  /**
   * The task as a client would see it now, with no owner check: `undefined`
   * when there is none or it expired. A task whose process stopped is turned
   * `failed` here.
   */
  async get(taskId: string): Promise<StoredTask | undefined> {
    const task = await this.read(taskId);
    if (!task || isTerminal(task) || !task.leaseUntil) return task;
    if (Date.parse(task.leaseUntil) >= Date.now()) return task;
    const message = 'The server that ran this task stopped before it finished';
    this.logger.warn(`Task ${taskId}: ${message}`);
    return (
      (await this.change(
        taskId,
        (t) =>
          !isTerminal(t) && t.leaseUntil && Date.parse(t.leaseUntil) < Date.now()
            ? this.endWith({
                error: { code: ProtocolErrorCode.InternalError, message },
              })
            : undefined,
      )) ?? task
    );
  }

  /** Finish a task with a `CallToolResult`. `false` when it was terminal already, or gone. */
  complete(taskId: string, result: Record<string, unknown>): Promise<boolean> {
    return this.settle(taskId, { result });
  }

  /** Fail a task with a JSON-RPC error. `false` when it was terminal already, or gone. */
  fail(taskId: string, error: McpTaskError): Promise<boolean> {
    return this.settle(taskId, { error });
  }

  /**
   * Cancel a task. The work, wherever it runs, sees its `signal` abort at its
   * next look at the store. `false` when it was terminal already, or gone.
   */
  async cancel(
    taskId: string,
    statusMessage = 'The task was cancelled',
  ): Promise<boolean> {
    let changed = false;
    await this.change(taskId, (t) => {
      if (isTerminal(t)) return undefined;
      changed = true;
      return {
        status: 'cancelled',
        statusMessage,
        inputRequests: undefined,
        inputResponses: undefined,
        leaseUntil: null,
        lastUpdatedAt: now(),
      };
    });
    this.wake(taskId);
    return changed;
  }

  /** A text for the client about the state of the work. `false` when terminal or gone. */
  async setStatusMessage(taskId: string, message: string): Promise<boolean> {
    let changed = false;
    await this.change(taskId, (t) => {
      if (isTerminal(t)) return undefined;
      changed = true;
      return { statusMessage: message, lastUpdatedAt: now() };
    });
    return changed;
  }

  /**
   * Ask the client for input: the task is `input_required` with these requests
   * (added to any that are outstanding) until `tasks/update` brings an answer
   * for each. Throws when a key was asked before in this task: the spec
   * forbids a reused key. `false` when terminal or gone.
   */
  async requestInput(taskId: string, requests: InputRequests): Promise<boolean> {
    const keys = Object.keys(requests);
    if (keys.length === 0) throw new Error('requestInput needs at least one request');
    let changed = false;
    await this.change(taskId, (t) => {
      if (isTerminal(t)) return undefined;
      const reused = keys.filter((k) => t.inputKeys?.includes(k));
      if (reused.length > 0) {
        throw new Error(
          `Task ${taskId} asked for input ${reused.join(', ')} before; ` +
            'an input key is never reused in one task',
        );
      }
      changed = true;
      return {
        status: 'input_required',
        inputRequests: { ...t.inputRequests, ...requests },
        inputKeys: [...(t.inputKeys ?? []), ...keys],
        lastUpdatedAt: now(),
      };
    });
    return changed;
  }

  /**
   * Take the answers to these keys, when all of them arrived, and remove them
   * from the task. `undefined` while any is missing.
   */
  async takeInputResponses(
    taskId: string,
    keys: string[],
  ): Promise<InputResponses | undefined> {
    let taken: InputResponses | undefined;
    await this.change(taskId, (t) => {
      taken = undefined;
      const responses = t.inputResponses ?? {};
      if (!keys.every((k) => k in responses)) return undefined;
      taken = Object.fromEntries(keys.map((k) => [k, responses[k]]));
      const rest = Object.fromEntries(
        Object.entries(responses).filter(([k]) => !keys.includes(k)),
      );
      return {
        inputResponses: Object.keys(rest).length > 0 ? rest : undefined,
      };
    });
    return taken;
  }

  /**
   * `tasks/update`: keep the answers to outstanding requests and ignore the
   * rest (keys never asked, answered already, or of a terminal task), as the
   * spec says. The task is `working` again once no request is outstanding.
   */
  async answer(taskId: string, responses: InputResponses): Promise<void> {
    await this.change(taskId, (t) => {
      if (isTerminal(t) || !t.inputRequests) return undefined;
      const outstanding = t.inputRequests;
      const accepted = Object.entries(responses).filter(
        ([k]) => k in outstanding,
      );
      if (accepted.length === 0) return undefined;
      const left = Object.fromEntries(
        Object.entries(outstanding).filter(
          ([k]) => !accepted.some(([a]) => a === k),
        ),
      );
      const open = Object.keys(left).length > 0;
      return {
        status: open ? 'input_required' : 'working',
        inputRequests: open ? left : undefined,
        inputResponses: {
          ...t.inputResponses,
          ...Object.fromEntries(accepted),
        },
        lastUpdatedAt: now(),
      };
    });
    this.wake(taskId);
  }

  // ---------------------------------------------------------------------------
  // Work that runs in this process
  // ---------------------------------------------------------------------------

  /**
   * Run the work of a task made with `held: true`, in the background. This
   * process renews the lease while the work runs, and looks at the store at
   * most every `pollIntervalMs` for a cancel or new answers (at once for a
   * `tasks/*` call that this process serves).
   */
  run(
    task: StoredTask,
    work: (handle: McpTaskHandle) => Promise<McpTaskOutcome>,
  ): void {
    const { taskId } = task;
    const entry: RunningTask = {
      abort: new AbortController(),
      waiters: new Set(),
    };
    this.running.set(taskId, entry);
    const every = Math.max(
      50,
      Math.min(
        task.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
        Math.floor(this.leaseMs / 3),
      ),
    );
    const timer = setInterval(() => void this.look(taskId, entry), every);
    timer.unref?.();
    // Work that ignores its signal may run on; nothing of the task is left to
    // look at for it, so the store is not read for it any more.
    entry.abort.signal.addEventListener('abort', () => clearInterval(timer), {
      once: true,
    });

    const handle = this.handle(taskId, entry);
    void (async () => {
      let outcome: McpTaskOutcome;
      try {
        outcome = await work(handle);
      } catch (error) {
        // `work` turns the errors of a tool into an outcome; reaching here is a
        // fault of the library or the store, so nothing of it goes out.
        this.logger.error(`Task ${taskId} failed`, error as Error);
        outcome = {
          error: { code: ProtocolErrorCode.InternalError, message: 'Internal error' },
        };
      }
      try {
        await this.settle(taskId, outcome, false);
      } catch (error) {
        this.logger.error(`Task ${taskId}: the result was not stored`, error as Error);
      }
    })().finally(() => {
      clearInterval(timer);
      this.running.delete(taskId);
      for (const wake of entry.waiters) wake();
    });
  }

  /**
   * Stop the work that runs in this process: its signal aborts, and each task
   * is `failed` (it would be at the end of its lease anyway). The strategy
   * calls it from `close()`, so `app.close()` does not leave work running on
   * providers that are being destroyed.
   */
  async shutdown(): Promise<void> {
    const running = [...this.running.entries()];
    await Promise.all(
      running.map(async ([taskId, entry]) => {
        try {
          await this.settle(
            taskId,
            {
              error: {
                code: ProtocolErrorCode.InternalError,
                message: 'The server that ran this task shut down',
              },
            },
            false,
          );
        } catch (error) {
          this.logger.warn(
            `Task ${taskId}: not marked failed at shutdown (${(error as Error).message})`,
          );
        }
        entry.abort.abort(
          new DOMException('The server shut down', 'AbortError'),
        );
      }),
    );
  }

  private handle(taskId: string, entry: RunningTask): McpTaskHandle {
    const { signal } = entry.abort;
    return {
      taskId,
      signal,
      setStatusMessage: async (message) => {
        await this.setStatusMessage(taskId, message);
      },
      input: async (requests) => {
        signal.throwIfAborted();
        await this.requestInput(taskId, requests);
        const keys = Object.keys(requests);
        for (;;) {
          signal.throwIfAborted();
          const taken = await this.takeInputResponses(taskId, keys);
          if (taken) return taken;
          await this.nextLook(entry);
        }
      },
    };
  }

  /** Resolves at the next look at the store, a local `tasks/*` call, or the abort. */
  private nextLook(entry: RunningTask): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        entry.waiters.delete(done);
        entry.abort.signal.removeEventListener('abort', done);
        resolve();
      };
      entry.waiters.add(done);
      entry.abort.signal.addEventListener('abort', done, { once: true });
    });
  }

  /** The periodic look of a running task: abort it when it ended elsewhere, renew its lease. */
  private async look(taskId: string, entry: RunningTask): Promise<void> {
    try {
      const task = await this.read(taskId);
      if (!task || isTerminal(task)) {
        entry.abort.abort(
          new DOMException(
            task?.status === 'cancelled'
              ? 'The task was cancelled'
              : 'The task ended',
            'AbortError',
          ),
        );
      } else if (
        task.leaseUntil &&
        Date.parse(task.leaseUntil) - Date.now() < (this.leaseMs * 2) / 3
      ) {
        await this.change(taskId, (t) =>
          isTerminal(t) ? undefined : { leaseUntil: this.leaseFromNow() },
        );
      }
    } catch (error) {
      this.logger.warn(
        `Task ${taskId}: the store did not answer (${(error as Error).message})`,
      );
    }
    for (const wake of [...entry.waiters]) wake();
  }

  /** A `tasks/*` call in this process changed a task that runs here: look now. */
  private wake(taskId: string): void {
    const entry = this.running.get(taskId);
    if (entry) void this.look(taskId, entry);
  }

  // ---------------------------------------------------------------------------
  // The wire
  // ---------------------------------------------------------------------------

  /** The `CreateTaskResult` that `tools/call` answers with. */
  static toCreateTaskResult(task: StoredTask): CreateTaskResult {
    const handle: CreateTaskResult = { resultType: 'task', ...McpTasks.base(task) };
    taskHandles.add(handle);
    return handle;
  }

  /** The `DetailedTask` of `tasks/get`. */
  static toDetailedTask(task: StoredTask): Record<string, unknown> {
    const detailed: Record<string, unknown> = {
      resultType: 'complete',
      ...McpTasks.base(task),
    };
    if (task.status === 'input_required') {
      detailed.inputRequests = task.inputRequests ?? {};
    }
    if (task.status === 'completed') detailed.result = task.result ?? {};
    if (task.status === 'failed') {
      detailed.error = task.error ?? {
        code: ProtocolErrorCode.InternalError,
        message: 'Internal error',
      };
    }
    return detailed;
  }

  private static base(task: StoredTask) {
    return {
      taskId: task.taskId,
      status: task.status,
      ...(task.statusMessage !== undefined && {
        statusMessage: task.statusMessage,
      }),
      createdAt: task.createdAt,
      lastUpdatedAt: task.lastUpdatedAt,
      ttlMs: task.ttlMs,
      ...(task.pollIntervalMs !== undefined && {
        pollIntervalMs: task.pollIntervalMs,
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // Store access
  // ---------------------------------------------------------------------------

  /** `wake`: abort the work when it runs here (not when the work itself ended). */
  private async settle(
    taskId: string,
    outcome: McpTaskOutcome,
    wake = true,
  ): Promise<boolean> {
    let changed = false;
    await this.change(taskId, (t) => {
      if (isTerminal(t)) return undefined;
      changed = true;
      return this.endWith(outcome);
    });
    if (wake) this.wake(taskId);
    return changed;
  }

  private endWith(outcome: McpTaskOutcome): Change {
    const ended: Change = {
      inputRequests: undefined,
      inputResponses: undefined,
      leaseUntil: null,
      lastUpdatedAt: now(),
    };
    if ('error' in outcome) {
      return {
        ...ended,
        status: 'failed',
        statusMessage: outcome.error.message,
        error: outcome.error,
      };
    }
    return {
      ...ended,
      status: 'completed',
      statusMessage: undefined,
      result: outcome.result,
    };
  }

  /** The task, or `undefined` when there is none or it expired (and then it is removed). */
  private async read(taskId: string): Promise<StoredTask | undefined> {
    const task = await this.store.get(taskId);
    if (task?.expiresAt && Date.parse(task.expiresAt) <= Date.now()) {
      await this.store.delete(taskId);
      return undefined;
    }
    return task;
  }

  /**
   * Read, decide, compare and set, until no other writer came first. `decide`
   * returns `undefined` for "no change". Returns the task as it is after.
   */
  private async change(
    taskId: string,
    decide: (task: StoredTask) => Change | undefined,
  ): Promise<StoredTask | undefined> {
    for (let round = 0; round < MAX_CAS_ROUNDS; round++) {
      const task = await this.read(taskId);
      if (!task) return undefined;
      const change = decide(task);
      if (!change) return task;
      const updated = await this.store.update(taskId, change, task.version);
      if (updated) return updated;
    }
    throw new Error(`Task ${taskId}: too many concurrent changes`);
  }

  private leaseFromNow(): string {
    return new Date(Date.now() + this.leaseMs).toISOString();
  }
}
