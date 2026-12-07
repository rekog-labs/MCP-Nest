/**
 * The task store contract (`verifyTaskStore`), on the memory store and on the
 * SQLite store of the replica conformance run: a host runs the same check on
 * its own store.
 */
import { describe, expect, it } from 'bun:test';
import { InMemoryTaskStore, StoredTask, verifyTaskStore } from '@rekog/mcp-nest';
import { SqliteTaskStore } from './conformance/sqlite-task-store';

describe('task store contract', () => {
  it('the memory store keeps it', () =>
    verifyTaskStore(() => new InMemoryTaskStore()));

  it('the SQLite test store keeps it', () =>
    verifyTaskStore(() => new SqliteTaskStore()));

  it('catches a store that ignores the version', async () => {
    const broken = new InMemoryTaskStore();
    const update = broken.update.bind(broken);
    broken.update = async (id, change) => {
      const current = (await broken.get(id)) as StoredTask | undefined;
      return current ? update(id, change, current.version) : undefined;
    };
    await expect(verifyTaskStore(() => broken)).rejects.toThrow(
      'stale expectedVersion',
    );
  });

  it('catches a store that hands out its own record', async () => {
    const leaky = new InMemoryTaskStore();
    const rows = new Map<string, StoredTask>();
    leaky.create = async (task) => {
      if (rows.has(task.taskId)) throw new Error('exists');
      rows.set(task.taskId, task);
    };
    leaky.get = async (id) => rows.get(id);
    await expect(verifyTaskStore(() => leaky)).rejects.toThrow(
      'does not change the stored task',
    );
  });

  it('the memory store drops a task after its TTL', async () => {
    const store = new InMemoryTaskStore();
    const at = new Date().toISOString();
    await store.create({
      taskId: 'short',
      owner: null,
      status: 'working',
      createdAt: at,
      lastUpdatedAt: at,
      ttlMs: 10,
      expiresAt: new Date(Date.now() + 10).toISOString(),
      version: 0,
      leaseUntil: null,
    });
    expect(await store.get('short')).toBeDefined();
    await new Promise((r) => setTimeout(r, 20));
    expect(await store.get('short')).toBeUndefined();
  });
});
