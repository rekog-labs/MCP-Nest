import { randomBytes } from 'node:crypto';
import type { McpTaskStore, StoredTask } from './task.types';

/**
 * Check that a task store keeps the contract of {@link McpTaskStore} that the
 * library relies on, with no test framework: it throws an `Error` that names
 * the first broken rule. Run it in your own tests on a fresh store:
 *
 * ```ts
 * it('keeps the task store contract', () => verifyTaskStore(() => new PgTaskStore(pool)));
 * ```
 *
 * `makeStore` is called once; the check makes its own task ids, so a shared
 * database is fine.
 */
export async function verifyTaskStore(
  makeStore: () => McpTaskStore | Promise<McpTaskStore>,
): Promise<void> {
  const store = await makeStore();
  const check = (ok: boolean, rule: string) => {
    if (!ok) throw new Error(`Task store contract: ${rule}`);
  };
  const task = (): StoredTask => {
    const at = new Date().toISOString();
    return {
      taskId: `contract-${randomBytes(12).toString('base64url')}`,
      owner: 'alice',
      status: 'working',
      statusMessage: 'Started',
      createdAt: at,
      lastUpdatedAt: at,
      ttlMs: 3_600_000,
      pollIntervalMs: 1000,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      version: 0,
      toolName: 'contract',
      inputKeys: [],
      leaseUntil: null,
    };
  };

  // create / get
  const first = task();
  await store.create(first);
  const read = await store.get(first.taskId);
  check(
    !!read && JSON.stringify(sorted(read)) === JSON.stringify(sorted(first)),
    'get returns the task as it was created',
  );
  check(
    (await store.get(`${first.taskId}-unknown`)) === undefined,
    'get of an unknown id returns undefined',
  );
  let duplicate = false;
  try {
    await store.create({ ...first, status: 'completed' });
  } catch {
    duplicate = true;
  }
  check(duplicate, 'create rejects an id that exists');
  check(
    (await store.get(first.taskId))?.status === 'working',
    'a refused create leaves the stored task as it was',
  );

  // a returned record is a copy
  read!.status = 'failed';
  check(
    (await store.get(first.taskId))?.status === 'working',
    'a change of a returned record does not change the stored task',
  );

  // update: compare and set
  const updated = await store.update(
    first.taskId,
    {
      status: 'input_required',
      inputRequests: {
        ask: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message: 'Go on?',
            requestedSchema: { type: 'object', properties: {} },
          },
        },
      },
    },
    0,
  );
  check(updated?.version === 1, 'update sets version to expectedVersion + 1');
  check(
    updated?.status === 'input_required' && !!updated.inputRequests?.ask,
    'update applies the change and returns the new record',
  );
  check(
    updated?.statusMessage === 'Started' && updated.owner === 'alice',
    'update keeps the fields that the change does not name',
  );
  check(
    (await store.update(first.taskId, { status: 'cancelled' }, 0)) ===
      undefined,
    'update with a stale expectedVersion returns undefined',
  );
  check(
    (await store.get(first.taskId))?.status === 'input_required',
    'a refused update changes nothing',
  );
  check(
    (await store.update(`${first.taskId}-unknown`, { status: 'failed' }, 0)) ===
      undefined,
    'update of an unknown id returns undefined',
  );
  const cleared = await store.update(
    first.taskId,
    { status: 'working', inputRequests: undefined, statusMessage: undefined },
    1,
  );
  check(
    !!cleared &&
      cleared.inputRequests === undefined &&
      cleared.statusMessage === undefined &&
      (await store.get(first.taskId))?.inputRequests === undefined,
    'a field set to undefined in a change is removed',
  );

  // one winner among concurrent writers
  const second = task();
  await store.create(second);
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      store.update(second.taskId, { statusMessage: `writer ${i}` }, 0),
    ),
  );
  check(
    results.filter((r) => r !== undefined).length === 1,
    'of concurrent updates with the same expectedVersion, exactly one wins',
  );

  // delete
  await store.delete(first.taskId);
  await store.delete(second.taskId);
  check(
    (await store.get(first.taskId)) === undefined,
    'get after delete returns undefined',
  );
  await store.delete(first.taskId);
}

function sorted(value: object): object {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}
