/**
 * A task store on SQLite (bun's built-in `bun:sqlite`), for tests only: the
 * replica run of `scripts/tasks-conformance.sh` shares one file between two
 * server processes, and `tests/mcp-task-store.spec.ts` runs the store contract
 * on it. It is also the smallest example of a store over a database: one row
 * per task, the record as JSON, and the compare-and-set in the `WHERE`.
 */
import { Database } from 'bun:sqlite';
import type { McpTaskStore, StoredTask } from '@rekog/mcp-nest';

export class SqliteTaskStore implements McpTaskStore {
  private readonly db: Database;

  constructor(path = ':memory:') {
    this.db = new Database(path, { create: true });
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS mcp_task (task_id TEXT PRIMARY KEY, version INTEGER NOT NULL, data TEXT NOT NULL)',
    );
  }

  create(task: StoredTask): Promise<void> {
    this.db
      .query('INSERT INTO mcp_task (task_id, version, data) VALUES (?, ?, ?)')
      .run(task.taskId, task.version, JSON.stringify(task));
    return Promise.resolve();
  }

  get(taskId: string): Promise<StoredTask | undefined> {
    const row = this.db
      .query('SELECT data FROM mcp_task WHERE task_id = ?')
      .get(taskId) as { data: string } | null;
    return Promise.resolve(row ? (JSON.parse(row.data) as StoredTask) : undefined);
  }

  async update(
    taskId: string,
    change: Partial<Omit<StoredTask, 'taskId' | 'version'>>,
    expectedVersion: number,
  ): Promise<StoredTask | undefined> {
    const current = await this.get(taskId);
    if (!current || current.version !== expectedVersion) return undefined;
    const next = { ...current, ...change, taskId, version: expectedVersion + 1 };
    // JSON drops the fields that the change set to undefined.
    const data = JSON.stringify(next);
    const { changes } = this.db
      .query('UPDATE mcp_task SET data = ?, version = ? WHERE task_id = ? AND version = ?')
      .run(data, next.version, taskId, expectedVersion);
    return changes === 1 ? (JSON.parse(data) as StoredTask) : undefined;
  }

  delete(taskId: string): Promise<void> {
    this.db.query('DELETE FROM mcp_task WHERE task_id = ?').run(taskId);
    return Promise.resolve();
  }
}
