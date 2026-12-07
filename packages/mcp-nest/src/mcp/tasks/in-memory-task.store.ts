import type { McpTaskStore, StoredTask } from './task.types';

/**
 * The default task store: a map in this process. Tasks are lost at a restart
 * and another replica does not see them; give a store of your own
 * (`McpServerOptions.tasks.store`) for more than one process.
 *
 * Records are copied in and out, so a caller cannot change a stored task
 * without {@link update} — the same as a store over a database.
 */
export class InMemoryTaskStore implements McpTaskStore {
  private readonly tasks = new Map<string, StoredTask>();
  private lastSweep = 0;

  create(task: StoredTask): Promise<void> {
    this.sweep();
    if (this.tasks.has(task.taskId)) {
      return Promise.reject(new Error(`Task ${task.taskId} exists`));
    }
    this.tasks.set(task.taskId, structuredClone(task));
    return Promise.resolve();
  }

  get(taskId: string): Promise<StoredTask | undefined> {
    const task = this.live(taskId);
    return Promise.resolve(task && structuredClone(task));
  }

  update(
    taskId: string,
    change: Partial<Omit<StoredTask, 'taskId' | 'version'>>,
    expectedVersion: number,
  ): Promise<StoredTask | undefined> {
    const task = this.live(taskId);
    if (!task || task.version !== expectedVersion) {
      return Promise.resolve(undefined);
    }
    const next: StoredTask = {
      ...task,
      ...structuredClone(change),
      taskId,
      version: expectedVersion + 1,
    };
    this.tasks.set(taskId, next);
    return Promise.resolve(structuredClone(next));
  }

  delete(taskId: string): Promise<void> {
    this.tasks.delete(taskId);
    return Promise.resolve();
  }

  private live(taskId: string): StoredTask | undefined {
    const task = this.tasks.get(taskId);
    if (task && expired(task, Date.now())) {
      this.tasks.delete(taskId);
      return undefined;
    }
    return task;
  }

  /** Drop expired tasks, so a server that is never asked about them again does not keep them. */
  private sweep(): void {
    const now = Date.now();
    if (now - this.lastSweep < 1000) return;
    this.lastSweep = now;
    for (const [id, task] of this.tasks) {
      if (expired(task, now)) this.tasks.delete(id);
    }
  }
}

function expired(task: StoredTask, now: number): boolean {
  return task.expiresAt !== null && Date.parse(task.expiresAt) <= now;
}
