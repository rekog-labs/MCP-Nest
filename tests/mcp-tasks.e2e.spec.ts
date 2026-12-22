/**
 * Tasks — the `io.modelcontextprotocol/tasks` extension of protocol revision
 * `2026-07-28` (SEP-2663).
 *
 * Spec: https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks.html
 *
 * Raw posts on the modern wire, because no SDK client has a task runtime yet.
 * Each block is one row of the behaviour table of `docs/tasks.md`.
 */
import {
  Controller,
  INestApplication,
  Injectable,
  Logger,
  UseFilters,
} from '@nestjs/common';
import { Ctx, Payload } from '@nestjs/microservices';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { ProtocolError } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { z } from 'zod';
import {
  acceptedContent,
  InMemoryTaskStore,
  inputRequired,
  McpContext,
  McpController,
  McpExceptionFilter,
  McpStrategy,
  McpTaskRequest,
  Tool,
} from '@rekog/mcp-nest';
import { bootstrapMcpApp, MODERN_PROTOCOL_VERSION as MODERN } from './utils';

const TASKS = 'io.modelcontextprotocol/tasks';
const TASK_CAPS = { extensions: { [TASKS]: {} } };

const elicit = (message: string, properties: Record<string, unknown>) => ({
  method: 'elicitation/create' as const,
  params: {
    mode: 'form' as const,
    message,
    requestedSchema: { type: 'object' as const, properties },
  },
});

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });

/** A text result (a returned string would be JSON-encoded). */
const say = (text: string) => ({ content: [{ type: 'text' as const, text }] });

/** What the tools saw, for the checks that the wire cannot show. */
const seen = { aborted: [] as string[], hostTasks: [] as string[] };

@Injectable()
@Controller()
@McpController()
class TaskTools {
  @Tool({
    name: 'greet',
    description: 'A plain tool',
    parameters: z.object({ name: z.string() }),
  })
  greet(@Payload() { name }: { name: string }) {
    return say(`Hello, ${name}!`);
  }

  @Tool({
    name: 'slow_compute',
    description: 'Sleeps, then answers',
    parameters: z.object({ seconds: z.number(), label: z.string().optional() }),
    task: true,
  })
  async slow(
    @Payload() { seconds, label }: { seconds: number; label?: string },
    @Ctx() ctx: McpContext,
  ) {
    try {
      await sleep(seconds * 1000, ctx.task?.signal);
    } catch (error) {
      seen.aborted.push(label ?? '');
      throw error;
    }
    return say(`Done after ${seconds}s${ctx.task ? ' in a task' : ''}`);
  }

  @Tool({
    name: 'with_output',
    description: 'A task with an output schema',
    outputSchema: z.object({ total: z.number() }),
    task: { ttlMs: 60_000, pollIntervalMs: 250 },
  })
  withOutput() {
    return { total: 42 };
  }

  @Tool({ name: 'failing_job', description: 'A tool error', task: true })
  failing() {
    return { content: [{ type: 'text', text: 'It went wrong' }], isError: true };
  }

  @Tool({ name: 'throwing_job', description: 'Throws', task: true })
  throwing() {
    throw new Error('boom');
  }

  @Tool({
    name: 'protocol_error_job',
    description: 'A JSON-RPC error',
    task: { manual: true },
  })
  protocolError(@Ctx() ctx: McpContext) {
    // Work of runAsTask runs outside the Nest pipeline, so its ProtocolError
    // is not masked by Nest's RPC exception handler.
    return ctx.runAsTask(() => {
      throw new ProtocolError(-32603, 'API rate limit exceeded', { retryIn: 60 });
    });
  }

  @Tool({ name: 'masked_protocol_error', description: 'Throws in the pipeline', task: true })
  maskedProtocolError() {
    throw new ProtocolError(-32603, 'API rate limit exceeded');
  }

  @Tool({
    name: 'bad_output',
    description: 'Breaks its output schema',
    outputSchema: z.object({ total: z.number() }),
    task: true,
  })
  badOutput() {
    return { total: 'many' };
  }

  @Tool({
    name: 'required_job',
    description: 'Only as a task',
    task: { support: 'required' },
  })
  required() {
    return say('ran');
  }

  @Tool({
    name: 'confirm_delete',
    description: 'Asks, then deletes',
    parameters: z.object({ filename: z.string() }),
    task: true,
  })
  async confirmDelete(
    @Payload() { filename }: { filename: string },
    @Ctx() ctx: McpContext,
  ) {
    const answers = await ctx.task!.input({
      confirm: elicit(`Delete ${filename}?`, { confirm: { type: 'boolean' } }),
    });
    const ok = acceptedContent(answers, 'confirm', z.object({ confirm: z.boolean() }));
    return say(ok?.confirm ? `Deleted ${filename}` : `Kept ${filename}`);
  }

  @Tool({ name: 'multi_input', description: 'Asks twice at once', task: true })
  async multi(@Ctx() ctx: McpContext) {
    await ctx.task!.setStatusMessage('Waiting for two answers');
    const answers = await ctx.task!.input({
      first: elicit('First?', { name: { type: 'string' } }),
      second: elicit('Second?', { name: { type: 'string' } }),
    });
    const name = (key: string) =>
      acceptedContent(answers, key, z.object({ name: z.string() }))?.name;
    return say(`${name('first')} and ${name('second')}`);
  }

  @Tool({ name: 'ask_twice', description: 'Reuses a key', task: true })
  async askTwice(@Ctx() ctx: McpContext) {
    await ctx.task!.input({ a: elicit('A?', {}) });
    await ctx.task!.input({ a: elicit('A again?', {}) });
    return say('unreachable');
  }

  @Tool({
    name: 'test_tool_with_task',
    description: 'A multi round trip, then a task',
    task: { support: 'required', manual: true },
  })
  mrtrThenTask(@Ctx() ctx: McpContext) {
    const answer = ctx.getAcceptedContent(
      'user_name',
      z.object({ name: z.string() }),
    );
    if (!answer) {
      return inputRequired({
        inputRequests: {
          user_name: elicit('Your name?', { name: { type: 'string' } }),
        },
      });
    }
    return ctx.runAsTask(async (task) => {
      await task.setStatusMessage('Greeting');
      return say(`Hello, ${answer.name}!`);
    });
  }

  @Tool({
    name: 'host_job',
    description: 'A task that the host finishes',
    task: { manual: true },
  })
  async hostJob(@Ctx() ctx: McpContext) {
    if (!ctx.clientSupportsTasks()) return say('done at once');
    const task = await ctx.createTask({ statusMessage: 'Queued' });
    seen.hostTasks.push(task.taskId);
    return task;
  }
}

@Injectable()
@Controller()
@McpController()
class EdgeTools {
  @Tool({ name: 'always_create', description: 'Makes a task, never asks', task: { manual: true } })
  alwaysCreate(@Ctx() ctx: McpContext) {
    return ctx.createTask();
  }

  @Tool({ name: 'always_run', description: 'Runs as a task, never asks', task: { manual: true } })
  alwaysRun(@Ctx() ctx: McpContext) {
    return ctx.runAsTask(() => Promise.resolve(say('ran')));
  }

  @Tool({ name: 'task_data', description: 'Plain data that looks like a task handle' })
  taskData() {
    return { resultType: 'task', taskId: 'not-a-task', status: 'working' };
  }

  @Tool({ name: 'nested_task', description: 'Tries a task inside a task', task: true })
  async nested(@Ctx() ctx: McpContext) {
    await ctx.createTask();
    return say('unreachable');
  }
}

// ---------------------------------------------------------------------------
// Wire helpers
// ---------------------------------------------------------------------------

let nextId = 1;

async function rawPost(
  port: number,
  body: unknown,
  headers: Record<string, string>,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://localhost:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const json = text.startsWith('event:')
    ? JSON.parse(
        text
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5))
          .pop()!,
      )
    : JSON.parse(text);
  return { status: res.status, json };
}

interface Caller {
  capabilities?: Record<string, unknown>;
  user?: string;
}

function call(
  port: number,
  method: string,
  params: Record<string, unknown>,
  { capabilities = TASK_CAPS, user }: Caller = {},
) {
  const name =
    (params.name as string | undefined) ?? (params.taskId as string | undefined);
  return rawPost(
    port,
    {
      jsonrpc: '2.0',
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientCapabilities': capabilities,
          'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '1' },
        },
      },
    },
    {
      'MCP-Protocol-Version': MODERN,
      'Mcp-Method': method,
      ...(name !== undefined ? { 'Mcp-Name': name } : {}),
      ...(user ? { 'x-user': user } : {}),
    },
  );
}

const callTool = (
  port: number,
  name: string,
  args: Record<string, unknown> = {},
  caller?: Caller,
  extra: Record<string, unknown> = {},
) => call(port, 'tools/call', { name, arguments: args, ...extra }, caller);

const getTask = (port: number, taskId: string, caller?: Caller) =>
  call(port, 'tasks/get', { taskId }, caller);

async function until(
  port: number,
  taskId: string,
  done: (task: any) => boolean,
  caller?: Caller,
): Promise<any> {
  const end = Date.now() + 5000;
  for (;;) {
    const { json } = await getTask(port, taskId, caller);
    if (json.error) throw new Error(JSON.stringify(json.error));
    if (done(json.result) || Date.now() > end) return json.result;
    await sleep(25);
  }
}

const terminal = (task: any) =>
  ['completed', 'failed', 'cancelled'].includes(task.status);

const resolveUser = (req: any) => {
  const user = req?.headers?.['x-user'];
  return typeof user === 'string' ? { sub: user } : undefined;
};

// ---------------------------------------------------------------------------

describe('Tasks — 2026-07-28 wire', () => {
  let app: INestApplication;
  let port: number;
  let strategy: McpStrategy;
  const hook: { refuse?: Error; seen: McpTaskRequest[] } = { seen: [] };

  beforeAll(async () => {
    ({ app, port, strategy } = await bootstrapMcpApp({
      controllers: [TaskTools, EdgeTools],
      resolveUser,
      tasks: { leaseMs: 300 },
    }));
    (strategy as any).beforeTaskRequest = (request: McpTaskRequest) => {
      hook.seen.push(request);
      if (hook.refuse) throw hook.refuse;
    };
  });
  afterAll(() => app.close());

  it('advertises the extension in server/discover', async () => {
    const { json } = await call(port, 'server/discover', {});
    expect(json.result.capabilities.extensions[TASKS]).toEqual({});
    expect(json.result.capabilities.tasks).toBeUndefined();
  });

  it('answers a task tool with a flat CreateTaskResult, then the result on tasks/get', async () => {
    const { json } = await callTool(port, 'slow_compute', { seconds: 0.2 });
    const created = json.result;
    expect(created.resultType).toBe('task');
    expect(created.taskId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.status).toBe('working');
    expect(created.ttlMs).toBe(3_600_000);
    expect(created.pollIntervalMs).toBe(1000);
    expect(Date.parse(created.createdAt)).not.toBeNaN();
    expect(created.task).toBeUndefined();
    expect(created.result).toBeUndefined();
    expect(created.requestState).toBeUndefined();

    const working = await getTask(port, created.taskId);
    expect(working.json.result.resultType).toBe('complete');
    expect(working.json.result.status).toBe('working');

    const done = await until(port, created.taskId, terminal);
    expect(done.status).toBe('completed');
    expect(done.result.content[0].text).toBe('Done after 0.2s in a task');
    expect(done.result._meta?.['io.modelcontextprotocol/related-task']).toBeUndefined();
    expect(done.error).toBeUndefined();
  });

  it('formats the result of a task as a tool result, output schema and options included', async () => {
    const { json } = await callTool(port, 'with_output');
    expect(json.result.ttlMs).toBe(60_000);
    expect(json.result.pollIntervalMs).toBe(250);
    const done = await until(port, json.result.taskId, terminal);
    expect(done.result.structuredContent).toEqual({ total: 42 });
  });

  it('runs a plain call for a client without the extension', async () => {
    const { json } = await callTool(port, 'slow_compute', { seconds: 0 }, {
      capabilities: {},
    });
    expect(json.result.resultType).toBe('complete');
    expect(json.result.taskId).toBeUndefined();
    expect(json.result.content[0].text).toBe('Done after 0s');
  });

  it('refuses a required task tool with -32021 for a client without the extension', async () => {
    const { json } = await callTool(port, 'required_job', {}, { capabilities: {} });
    expect(json.error.code).toBe(-32021);
    expect(json.error.data.requiredCapabilities.extensions[TASKS]).toEqual({});
  });

  it('createTask() and runAsTask() answer -32021 to a client without the extension', async () => {
    for (const tool of ['always_create', 'always_run']) {
      const { json } = await callTool(port, tool, {}, { capabilities: {} });
      expect(json.error.code).toBe(-32021);
      expect(json.error.data.requiredCapabilities.extensions[TASKS]).toEqual({});
    }
  });

  it('a plain tool whose data looks like a task handle stays a plain result', async () => {
    for (const capabilities of [{}, TASK_CAPS]) {
      const { json } = await callTool(port, 'task_data', {}, { capabilities });
      expect(json.result.resultType).toBe('complete');
      expect(JSON.parse(json.result.content[0].text).taskId).toBe('not-a-task');
    }
  });

  it('a task cannot start another task', async () => {
    const { json } = await callTool(port, 'nested_task');
    const done = await until(port, json.result.taskId, terminal);
    expect(done.status).toBe('completed');
    expect(done.result.isError).toBe(true);
  });

  it('refuses tasks/* with -32021 for a client without the extension, before the store', async () => {
    for (const [method, params] of [
      ['tasks/get', { taskId: 'x' }],
      ['tasks/update', { taskId: 'x', inputResponses: {} }],
      ['tasks/cancel', { taskId: 'x' }],
    ] as const) {
      const { json } = await call(port, method, params, { capabilities: {} });
      expect(json.error.code).toBe(-32021);
    }
  });

  it('answers -32602 for an unknown task', async () => {
    for (const method of ['tasks/get', 'tasks/cancel']) {
      const { json } = await call(port, method, { taskId: 'no-such-task' });
      expect(json.error.code).toBe(-32602);
      expect(json.error.message).toContain('Task not found');
    }
  });

  it('has no tasks/list and no tasks/result', async () => {
    expect((await call(port, 'tasks/list', {})).json.error.code).toBe(-32601);
    expect(
      (await call(port, 'tasks/result', { taskId: 'x' })).json.error.code,
    ).toBe(-32601);
  });

  it('cancels: an empty acknowledgement, cancelled at once, the signal aborts, and again is the same', async () => {
    const { json } = await callTool(port, 'slow_compute', {
      seconds: 60,
      label: 'cancel-me',
    });
    const { taskId } = json.result;
    const ack = await call(port, 'tasks/cancel', { taskId });
    expect(ack.json.result.resultType).toBe('complete');
    expect(Object.keys(ack.json.result).sort()).toEqual(['_meta', 'resultType']);
    const after = await getTask(port, taskId);
    expect(after.json.result.status).toBe('cancelled');
    await sleep(50);
    expect(seen.aborted).toContain('cancel-me');
    const again = await call(port, 'tasks/cancel', { taskId });
    expect(again.json.result.resultType).toBe('complete');
  });

  it('a tool error is completed with isError, a thrown error too, as a plain call answers', async () => {
    for (const [tool, text] of [
      ['failing_job', 'It went wrong'],
      // masked by Nest's RPC exception handler, as in a plain call
      ['throwing_job', 'Internal server error'],
      ['masked_protocol_error', 'Internal server error'],
    ]) {
      const { json } = await callTool(port, tool);
      const done = await until(port, json.result.taskId, terminal);
      expect(done.status).toBe('completed');
      expect(done.result.isError).toBe(true);
      expect(done.result.content[0].text).toBe(text);
    }
  });

  it('a JSON-RPC error is failed, with the error and no result', async () => {
    const { json } = await callTool(port, 'protocol_error_job');
    const done = await until(port, json.result.taskId, terminal);
    expect(done.status).toBe('failed');
    expect(done.error).toEqual({
      code: -32603,
      message: 'API rate limit exceeded',
      data: { retryIn: 60 },
    });
    expect(done.statusMessage).toBe('API rate limit exceeded');
    expect(done.result).toBeUndefined();
  });

  it('a result that breaks the output schema is failed, as a plain call is a JSON-RPC error', async () => {
    const { json } = await callTool(port, 'bad_output');
    const done = await until(port, json.result.taskId, terminal);
    expect(done.status).toBe('failed');
    expect(done.error.code).toBe(-32603);
    expect(done.error.message).toContain('outputSchema');
  });

  it('asks for input mid-task and resumes on tasks/update', async () => {
    const { json } = await callTool(port, 'confirm_delete', { filename: 'a.txt' });
    const { taskId } = json.result;
    const waiting = await until(port, taskId, (t) => t.status !== 'working');
    expect(waiting.status).toBe('input_required');
    expect(waiting.inputRequests.confirm.method).toBe('elicitation/create');

    const ack = await call(port, 'tasks/update', {
      taskId,
      inputResponses: {
        confirm: { action: 'accept', content: { confirm: true } },
        never_asked: { action: 'accept', content: {} },
      },
    });
    expect(ack.json.result.resultType).toBe('complete');
    expect(ack.json.result.status).toBeUndefined();
    const done = await until(port, taskId, terminal);
    expect(done.result.content[0].text).toBe('Deleted a.txt');
  });

  it('keeps input_required with only the open key after a partial update', async () => {
    const { json } = await callTool(port, 'multi_input');
    const { taskId } = json.result;
    const waiting = await until(port, taskId, (t) => t.status !== 'working');
    expect(Object.keys(waiting.inputRequests).sort()).toEqual(['first', 'second']);
    expect(waiting.statusMessage).toBe('Waiting for two answers');

    await call(port, 'tasks/update', {
      taskId,
      inputResponses: { first: { action: 'accept', content: { name: 'Ada' } } },
    });
    const partial = (await getTask(port, taskId)).json.result;
    expect(partial.status).toBe('input_required');
    expect(Object.keys(partial.inputRequests)).toEqual(['second']);

    await call(port, 'tasks/update', {
      taskId,
      inputResponses: { second: { action: 'accept', content: { name: 'Bo' } } },
    });
    const done = await until(port, taskId, terminal);
    expect(done.result.content[0].text).toBe('Ada and Bo');
  });

  it('never asks the same input key twice in one task', async () => {
    const { json } = await callTool(port, 'ask_twice');
    const { taskId } = json.result;
    await until(port, taskId, (t) => t.status === 'input_required');
    await call(port, 'tasks/update', {
      taskId,
      inputResponses: { a: { action: 'accept', content: {} } },
    });
    const done = await until(port, taskId, terminal);
    expect(done.status).toBe('completed');
    expect(done.result.isError).toBe(true);
    // The error goes to the log; Nest masks it for the client, as for a plain call.
    expect(done.result.content[0].text).toBe('Internal server error');
  });

  it('a multi round trip first, then a task on the round with the answer', async () => {
    const r1 = await callTool(port, 'test_tool_with_task', {}, {
      capabilities: { elicitation: {}, ...TASK_CAPS },
    });
    expect(r1.json.result.resultType).toBe('input_required');
    expect(r1.json.result.taskId).toBeUndefined();

    const r2 = await callTool(
      port,
      'test_tool_with_task',
      {},
      { capabilities: { elicitation: {}, ...TASK_CAPS } },
      {
        inputResponses: {
          user_name: { action: 'accept', content: { name: 'Alice' } },
        },
      },
    );
    expect(r2.json.result.resultType).toBe('task');
    expect(r2.json.result.requestState).toBeUndefined();
    const done = await until(port, r2.json.result.taskId, terminal);
    expect(done.result.content[0].text).toBe('Hello, Alice!');
  });

  it('a task that the host finishes itself, maybe much later', async () => {
    const plain = await callTool(port, 'host_job', {}, { capabilities: {} });
    expect(plain.json.result.content[0].text).toBe('done at once');

    const { json } = await callTool(port, 'host_job');
    expect(json.result.statusMessage).toBe('Queued');
    const { taskId } = json.result;
    expect(seen.hostTasks).toContain(taskId);
    await sleep(400); // longer than the lease: a host task has none
    expect((await getTask(port, taskId)).json.result.status).toBe('working');

    expect(await strategy.tasks.requestInput(taskId, { ok: elicit('OK?', {}) })).toBe(true);
    await call(port, 'tasks/update', {
      taskId,
      inputResponses: { ok: { action: 'accept', content: {} } },
    });
    expect(await strategy.tasks.takeInputResponses(taskId, ['ok'])).toEqual({
      ok: { action: 'accept', content: {} },
    });
    expect(
      await strategy.tasks.complete(taskId, {
        content: [{ type: 'text', text: 'Approved' }],
      }),
    ).toBe(true);
    expect(await strategy.tasks.fail(taskId, { code: -32603, message: 'late' })).toBe(false);
    const done = (await getTask(port, taskId)).json.result;
    expect(done.status).toBe('completed');
    expect(done.result.content[0].text).toBe('Approved');
  });

  it('another owner is the same "not found" as no task, and no owner is a bearer id', async () => {
    const { json } = await callTool(port, 'slow_compute', { seconds: 0 }, {
      user: 'alice',
    });
    const { taskId } = json.result;
    expect((await getTask(port, taskId, { user: 'alice' })).json.result.taskId).toBe(taskId);
    for (const caller of [{ user: 'bob' }, {}]) {
      for (const method of ['tasks/get', 'tasks/cancel']) {
        const { json: refused } = await call(port, method, { taskId }, caller);
        expect(refused.error.code).toBe(-32602);
        expect(refused.error.message).toBe('Failed to retrieve task: Task not found');
      }
    }

    const anonymous = (await callTool(port, 'slow_compute', { seconds: 0 })).json.result;
    expect(
      (await getTask(port, anonymous.taskId, { user: 'bob' })).json.result.taskId,
    ).toBe(anonymous.taskId);
  });

  it('runs the hook on every tasks/* call, with the checked task, and a refusal is its error', async () => {
    const { json } = await callTool(port, 'slow_compute', { seconds: 0 });
    const { taskId } = json.result;
    hook.seen.length = 0;
    await call(port, 'tasks/update', { taskId, inputResponses: {} });
    expect(hook.seen[0].method).toBe('tasks/update');
    expect(hook.seen[0].task.taskId).toBe(taskId);
    expect(hook.seen[0].inputResponses).toEqual({});

    hook.refuse = new ProtocolError(-32003, 'Not for you');
    const refused = await getTask(port, taskId);
    expect(refused.json.error).toEqual({ code: -32003, message: 'Not for you' });

    hook.refuse = new Error('database password is hunter2');
    const masked = await call(port, 'tasks/cancel', { taskId });
    expect(masked.json.error.code).toBe(-32603);
    expect(masked.json.error.message).toBe('Internal error');
    hook.refuse = undefined;
    // the refused cancel changed nothing
    expect((await until(port, taskId, terminal)).status).toBe('completed');
  });

  it('a task whose process stopped is failed when its lease runs out', async () => {
    const store = (strategy.tasks as any).store as InMemoryTaskStore;
    const task = await strategy.tasks.create({ owner: null, held: true });
    // No process runs it: nothing renews the lease of 300 ms.
    await sleep(400);
    const { json } = await getTask(port, task.taskId);
    expect(json.result.status).toBe('failed');
    expect(json.result.error.code).toBe(-32603);
    expect(json.result.statusMessage).toContain('stopped');
    expect((await store.get(task.taskId))?.status).toBe('failed');
  });

  it('a running task keeps its lease beyond leaseMs', async () => {
    const { json } = await callTool(port, 'slow_compute', { seconds: 0.8 });
    await sleep(500);
    expect((await getTask(port, json.result.taskId)).json.result.status).toBe('working');
    expect((await until(port, json.result.taskId, terminal)).status).toBe('completed');
  });
});

describe('Tasks — a 2025 client sees nothing of them', () => {
  let app: INestApplication;
  let port: number;

  beforeAll(async () => {
    ({ app, port } = await bootstrapMcpApp({
      controllers: [TaskTools],
    }));
  });
  afterAll(() => app.close());

  it('no extension, a plain call for an optional task tool, -32021 for a required one', async () => {
    const client = new Client({ name: 'legacy', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`)),
    );
    expect(client.getServerCapabilities()?.extensions?.[TASKS]).toBeUndefined();
    const result = (await client.callTool({
      name: 'slow_compute',
      arguments: { seconds: 0 },
    })) as any;
    expect(result.content[0].text).toBe('Done after 0s');
    await expect(
      client.callTool({ name: 'required_job', arguments: {} }),
    ).rejects.toMatchObject({ code: -32021 });
    await client.close();
  });
});

describe('Tasks — replicas that share one store', () => {
  const store = new InMemoryTaskStore();
  const apps: INestApplication[] = [];
  const ports: number[] = [];

  beforeAll(async () => {
    for (let i = 0; i < 2; i++) {
      const { app, port } = await bootstrapMcpApp({
        controllers: [TaskTools],
        tasks: { store: { type: 'custom', store }, leaseMs: 300 },
      });
      apps.push(app);
      ports.push(port);
    }
  });
  afterAll(() => Promise.all(apps.map((app) => app.close())));

  it('any replica answers tasks/get, tasks/update and tasks/cancel', async () => {
    const [a, b] = ports;
    const { json } = await callTool(a, 'confirm_delete', { filename: 'b.txt' });
    const { taskId } = json.result;
    const waiting = await until(b, taskId, (t) => t.status !== 'working');
    expect(waiting.status).toBe('input_required');
    await call(b, 'tasks/update', {
      taskId,
      inputResponses: { confirm: { action: 'accept', content: { confirm: false } } },
    });
    // replica A runs the work and sees the answer at its next look at the store
    const done = await until(b, taskId, terminal);
    expect(done.result.content[0].text).toBe('Kept b.txt');
  });

  it('a cancel on one replica aborts the work on the other', async () => {
    const [a, b] = ports;
    const { json } = await callTool(a, 'slow_compute', {
      seconds: 60,
      label: 'replica-cancel',
    });
    await call(b, 'tasks/cancel', { taskId: json.result.taskId });
    expect((await getTask(a, json.result.taskId)).json.result.status).toBe('cancelled');
    const end = Date.now() + 2000;
    while (!seen.aborted.includes('replica-cancel') && Date.now() < end) {
      await sleep(25);
    }
    expect(seen.aborted).toContain('replica-cancel');
  });
});

describe('Tasks — app.close() stops the work', () => {
  it('aborts the running work and fails its task', async () => {
    const store = new InMemoryTaskStore();
    const { app, port } = await bootstrapMcpApp({
      controllers: [TaskTools],
      tasks: { store: { type: 'custom', store } },
    });
    const { json } = await callTool(port, 'slow_compute', {
      seconds: 60,
      label: 'shutdown',
    });
    await app.close();
    expect(seen.aborted).toContain('shutdown');
    const task = await store.get(json.result.taskId);
    expect(task?.status).toBe('failed');
    expect(task?.error?.message).toContain('shut down');
  });
});

describe('Tasks — a store that fails', () => {
  it('the client gets "Internal error", never what the store said', async () => {
    const store = new InMemoryTaskStore();
    store.create = () =>
      Promise.reject(new Error('connect ECONNREFUSED postgres://admin:hunter2@db'));
    const { app, port } = await bootstrapMcpApp({
      controllers: [TaskTools],
      tasks: { store: { type: 'custom', store } },
    });
    try {
      const { json } = await callTool(port, 'slow_compute', { seconds: 0 });
      expect(json.error).toEqual({ code: -32603, message: 'Internal error' });
      expect(JSON.stringify(json)).not.toContain('hunter2');
    } finally {
      await app.close();
    }
  });
});

// ---------------------------------------------------------------------------

@McpController()
@UseFilters(McpExceptionFilter)
class LoggedTools {
  @Tool({ name: 'until_cancelled', description: 'Waits', task: true })
  async wait(@Payload() _args: unknown, @Ctx() ctx: McpContext) {
    await sleep(60_000, ctx.task?.signal);
  }

  @Tool({ name: 'failing_pipeline', description: 'Throws', task: true })
  failing() {
    throw new Error('pipeline boom');
  }

  @Tool({ name: 'failing_work_payload', description: 'Throws', task: { manual: true } })
  failingWorkPayload(@Payload() _args: unknown, @Ctx() ctx: McpContext) {
    return ctx.runAsTask(() => {
      throw { message: 'work boom' };
    });
  }

  @Tool({ name: 'failing_work', description: 'Throws', task: { manual: true } })
  failingWork(@Payload() _args: unknown, @Ctx() ctx: McpContext) {
    return ctx.runAsTask(() => {
      throw new Error('work boom');
    });
  }
}

describe('Tasks — error logging', () => {
  let app: INestApplication;
  let port: number;
  const errors = spyOn(Logger.prototype, 'error');

  beforeAll(async () => {
    ({ app, port } = await bootstrapMcpApp({ controllers: [LoggedTools] }));
  });
  afterAll(async () => {
    await app.close();
    errors.mockRestore();
  });

  it.each(['failing_pipeline', 'failing_work'])('logs the error of %s once', async (tool) => {
    errors.mockReset().mockImplementation(() => undefined);
    const { json } = await callTool(port, tool);
    const done = await until(port, json.result.taskId, terminal);
    expect(done.result.isError).toBe(true);
    expect(errors.mock.calls.map(([logged]) => String(logged))).toEqual([
      `Error: ${done.result.content[0].text}`,
    ]);
  });

  it('logs work that throws no Error', async () => {
    errors.mockReset().mockImplementation(() => undefined);
    const { json } = await callTool(port, 'failing_work_payload');
    await until(port, json.result.taskId, terminal);
    expect(errors.mock.calls).toEqual([[{ message: 'work boom' }]]);
  });

  it('does not log the error of work that a cancel stopped', async () => {
    errors.mockReset().mockImplementation(() => undefined);
    const { json } = await callTool(port, 'until_cancelled');
    await call(port, 'tasks/cancel', { taskId: json.result.taskId });
    await sleep(50);
    expect(errors).not.toHaveBeenCalled();
  });
});
