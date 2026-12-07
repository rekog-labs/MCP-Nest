# Tasks

A tool call that takes minutes should not hold a request open for minutes.
The **tasks** extension of protocol revision `2026-07-28`
(`io.modelcontextprotocol/tasks`,
[spec](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks.html))
lets a server answer `tools/call` at once with a **task**, and the client
polls for the result:

```
client                                    server
  │  tools/call (declares the extension)    │
  │ ───────────────────────────────────────▶│  stores the task, starts the work
  │  { resultType: "task", taskId, … }      │
  │ ◀───────────────────────────────────────│
  │  tasks/get { taskId }                   │
  │ ───────────────────────────────────────▶│
  │  { status: "working" | "input_required" │
  │    | "completed" + result | … }         │
  │ ◀───────────────────────────────────────│
  │  tasks/update { taskId, inputResponses }│  answers input mid-task
  │  tasks/cancel { taskId }                │  stops the work
```

The client declares the extension on **each request**; the server alone
decides whether a call becomes a task. There is no `tasks/list` and no
`tasks/result`: the result is part of `tasks/get`.

Runnable project: [`examples/tasks`](../examples/tasks/).

> **Experimental.** The task store (`McpTaskStore`, `StoredTask`) and
> `McpTasks` follow the extension as it is today. The TypeScript SDK has its
> own task runtime in review
> ([typescript-sdk#2782](https://github.com/modelcontextprotocol/typescript-sdk/pull/2782)),
> with a `TaskStore` of another shape. When mcp-nest moves onto it, a store
> written for this interface may need changes. The `task` option of `@Tool`
> and `ctx.task` are meant to stay.

## A tool that runs as a task

Add the option `task` to `@Tool`. It is still a tool: clients find it in
`tools/list` and call it with `tools/call`, and a task is only how one call
runs.

```typescript
@Tool({
  name: 'build_report',
  description: 'Builds a sales report. Takes a while.',
  parameters: z.object({ quarter: z.string() }),
  task: { pollIntervalMs: 2_000 }, // or task: true for the defaults
})
async buildReport(@Payload() { quarter }: Args, @Ctx() ctx: McpContext) {
  for (const region of REGIONS) {
    await this.reports.read(region, { signal: ctx.task?.signal }); // aborts on tasks/cancel
    await ctx.reportProgress({ progress: 1, message: `Read ${region}` }); // the task's status message
  }
  return { quarter, revenue: 1_250_000 }; // formatted as any tool result, output schema included
}
```

For a client that declared the extension, `tools/call` answers with the task
as soon as it is in the store, and the **whole Nest pipeline of the tool runs
in the background**: guards, interceptors, pipes, the handler and exception
filters apply to the work exactly as to a plain call. For any other client
the same tool is a plain call, and `ctx.task` is `undefined`.

What runs **before** the task exists: the unknown-tool check, `@ToolScopes()`
/ `@ToolRoles()` / `@PublicTool()`, and the validation of `parameters`; a
refusal there is the same error as for a plain call. A Nest **guard** or
**pipe** runs in the background with the rest of the pipeline, so its refusal
is a task that is `completed` with `isError`. Request-scoped providers work:
they live as long as the work. The raw request (`@Ctx() ctx`,
`ctx.getRawRequest()`) is an HTTP request that has its answer already.

| Option of `task` | Default | Meaning |
| --- | --- | --- |
| `support` | `'optional'` | `'required'`: a client without the extension (and every 2025-era client) gets `-32021` with `requiredCapabilities.extensions`, before the handler runs |
| `ttlMs` | server default (1 hour) | How long the task is kept, from its creation. `null`: no limit |
| `pollIntervalMs` | server default (1 s) | What the client is told to poll at; also how often the process that runs the task looks at the store |
| `manual` | `false` | The handler decides itself when the call becomes a task ([below](#a-task-after-a-question)) |

`registerTool()` takes the same `task` option for a dynamic tool.

### How a task ends

`tasks/get` returns what the call would have returned, as the spec requires:

| The work | The task |
| --- | --- |
| returns a value | `completed`, with the tool result in `result` |
| returns an `isError` result, or throws (masked by Nest as for a plain call, unless `McpExceptionFilter` or `RpcException` surfaces the message) | `completed`, `result.isError: true` |
| breaks its `outputSchema` (a JSON-RPC error for a plain call) | `failed`, with `error: { code, message }` |
| `runAsTask` work throws a `ProtocolError` | `failed`, with that error |
| is cancelled | `cancelled` at once; what the work returns later is dropped |

A `ProtocolError` thrown **inside the Nest pipeline** is masked by Nest's RPC
exception handler, as it is for a plain call, so it completes the task with
`isError`. To fail a task with a JSON-RPC error of your own, throw it from
`ctx.runAsTask()` work, or call `McpTasks.fail()`.

### What a handler gets: `ctx.task`

| | |
| --- | --- |
| `ctx.task.taskId` | The id |
| `ctx.task.signal` | An `AbortSignal` that aborts on `tasks/cancel`. Pass it on to `fetch`, a database query, a child process. Cancelling is cooperative: work that ignores the signal runs on, but the task is `cancelled` and its result is dropped |
| `ctx.task.setStatusMessage(text)` | A text for the client (`statusMessage` on `tasks/get`). `ctx.reportProgress({ message })` does the same |
| `ctx.task.input(requests)` | Ask the client for input in the middle of the work ([below](#input-in-the-middle-of-a-task)) |

There is no progress or log stream for a task (the request that started it
has its answer already): `ctx.log` goes to the server log, and a progress
`message` becomes the status message.

When a cancel aborts the work, the `AbortError` it throws goes through Nest's
RPC exception handler, which logs one `ERROR` line for it unless an exception
filter handles it ([`McpExceptionFilter`](./custom-controllers.md) does, with
no log). The task is `cancelled` either way.

`app.close()` aborts the work that runs in the process and marks those tasks
`failed`. Nest does that late: it calls the providers' `onModuleDestroy` and
`beforeApplicationShutdown` hooks first, and closes the microservices (the
strategy's `close()`) after them. Work that still runs in between may meet a
pool that is closed already. When that matters, stop the work first in the
hook that closes the resource: `async onModuleDestroy() { await
this.tasks.shutdown(); await this.pool.end(); }` (with `McpTasks` injected).

## Input in the middle of a task

```typescript
@Tool({ name: 'refund_order', parameters: z.object({ orderId: z.string() }), task: { support: 'required' } })
async refund(@Payload() { orderId }: Args, @Ctx() ctx: McpContext) {
  const answers = await ctx.task!.input({
    confirm: {
      method: 'elicitation/create',
      params: { mode: 'form', message: `Refund order ${orderId}?`, requestedSchema: CONFIRM },
    },
  });
  const ok = acceptedContent(answers, 'confirm', z.object({ confirm: z.boolean() }));
  return ok?.confirm ? 'Refunded' : 'Not refunded';
}
```

`input()` puts the task in `input_required` with these requests in
`inputRequests`, and resolves when `tasks/update` brought an answer for every
key (a client may answer one key at a time; the task stays `input_required`
with the open keys until the last one). Answers to keys that are not
outstanding are ignored. A key is never asked twice in one task, as the spec
requires; `input()` throws when it is. The answers are untrusted client input:
read them with `acceptedContent(answers, key, schema)`, as in a
[multi round trip](./mrtr.md).

## A task after a question

A tool that asks the person first and only then starts the long work runs a
[multi round trip](./mrtr.md) on the call itself, and becomes a task on the
round that has the answer. Set `manual: true` and call `ctx.runAsTask()`:

```typescript
@Tool({ name: 'deploy', task: { support: 'required', manual: true } })
deploy(@Ctx() ctx: McpContext) {
  const answer = ctx.getAcceptedContent('env', z.object({ env: z.string() }));
  if (!answer) return inputRequired({ inputRequests: { env: ASK_ENV } });
  return ctx.runAsTask(async (task) => this.deployer.run(answer.env, task.signal));
}
```

`runAsTask(work)` answers with the task and runs `work(task)` in the
background, outside the Nest pipeline (which has answered already). What
`work` returns is formatted as the tool's result; a `ProtocolError` it throws
fails the task with that error. With `manual: true` a handler may also answer
a plain result: `ctx.clientSupportsTasks()` says whether the call may become a
task.

## A task that the host finishes itself

Work that does not run in the handler — a job queue, a person who approves
tomorrow — makes the task with `ctx.createTask()` and finishes it later,
in any process that shares the store, through `McpTasks`:

```typescript
@Tool({ name: 'start_import', parameters: z.object({ source: z.string() }), task: { manual: true } })
async startImport(@Payload() { source }: Args, @Ctx() ctx: McpContext) {
  if (!ctx.clientSupportsTasks()) return this.queue.importNow(source);
  const task = await ctx.createTask({ ttlMs: 86_400_000, statusMessage: 'Queued' });
  await this.queue.add({ source, taskId: task.taskId });
  return task; // the CreateTaskResult
}

// in the worker, with McpTasks injected:
await this.tasks.complete(taskId, { content: [{ type: 'text', text: 'Imported 1204 rows' }] });
```

Put the strategy's instance in DI: `{ provide: McpTasks, useValue: strategy.tasks }`.
A worker in another process has no strategy: it makes its own on the same
store, `{ provide: McpTasks, useFactory: (store: PgTaskStore) => new McpTasks({ store: { type: 'custom', store } }), inject: [PgTaskStore] }`.
An app with several [named servers](./multiple-servers.md) has one `McpTasks`
for each: give each its own token.

| `McpTasks` | |
| --- | --- |
| `complete(taskId, callToolResult)` | `completed` |
| `fail(taskId, { code, message, data? })` | `failed` |
| `cancel(taskId, message?)` | `cancelled` |
| `setStatusMessage(taskId, text)` | |
| `requestInput(taskId, inputRequests)` | `input_required`; read the answers with `takeInputResponses(taskId, keys)` |
| `get(taskId)` | The stored task, with no owner check |
| `shutdown()` | Abort the work that runs in this process and fail its tasks |

Each returns `false` when the task was terminal already (a cancel came first,
for example) or is gone, and changes nothing then. A terminal task never
changes again.

A task made with `createTask()` holds no lease: only its TTL ends it, so a
host that loses the work should `fail()` it.

## The store

The server keeps no task in memory of its own: everything is in a **task
store**, which every replica reads. The setting has the shape of
`McpAuthModule`'s store:

```typescript
new McpStrategy({
  // …
  tasks: {
    store: { type: 'memory' },              // the default: one process only
    // store: { type: 'custom', store: new PgTaskStore(pool) },
    defaults: { ttlMs: 3_600_000, pollIntervalMs: 1_000 },
  },
});
// or, for a store that needs DI, before the app listens:
strategy.setTaskStore(app.get(PgTaskStore));
```

The memory store loses its tasks at a restart and is invisible to another
replica. A server with more than one replica gives a store of its own. It
implements four methods and no logic — the library does the rest:

```typescript
export interface McpTaskStore {
  create(task: StoredTask): Promise<void>;          // durable when it resolves; reject a duplicate id
  get(taskId: string): Promise<StoredTask | undefined>;
  update(taskId: string, change: Partial<StoredTask>, expectedVersion: number): Promise<StoredTask | undefined>;
  delete(taskId: string): Promise<void>;
}
```

`update` is a compare-and-set: it applies the change only when the stored
`version` is `expectedVersion`, sets `version` to `expectedVersion + 1`, and
returns the new record; else `undefined`, and the library reads again. A field
set to `undefined` in a change is removed. One row per task with the record as
JSON is enough; the compare-and-set is the `WHERE` of the `UPDATE`
(`tests/conformance/sqlite-task-store.ts` is a complete store in 50 lines).
Check yours with the contract that the library's own stores pass:

```typescript
import { verifyTaskStore } from '@rekog/mcp-nest';

it('keeps the task store contract', () => verifyTaskStore(() => new PgTaskStore(pool)));
```

`verifyTaskStore` throws an `Error` that names the first broken rule, and
needs no test framework. Core has no database dependency; a TypeORM or Redis
store would be a package of its own.

### Replicas

Any replica answers `tasks/get`, `tasks/update` and `tasks/cancel` from the
store. The replica that runs a task's work holds a **lease** (`leaseUntil`,
renewed every third of `tasks.leaseMs`, default 30 s) and looks at the store
every `pollIntervalMs` for a cancel or new answers (at once when the
`tasks/*` call reaches the same replica). A working task whose lease ran out
reads as `failed` ("The server that ran this task stopped before it
finished"). The work is not durable: a crash ends the task, it does not
resume it.

## Who may see a task

Every task has an **owner**, from the caller that made it:
`tasks.taskOwner(ctx)`, by default the user's `sub`, else its `id` (the user
of `McpServerOptions.resolveUser`, else `req.user`). Every `tasks/*` call
compares it with the caller, and another owner's task is the same `-32602`
"Task not found" as no task, so an id tells nothing. A task made with no user
has no owner, and its id — 32 random bytes — is the only key, as the spec
allows. A signed-in user with neither `sub` nor `id` gets no task (`-32603`)
until you set `taskOwner`.

## Gating `tasks/*` in a subclass

A host that gates its tools in a subclass of `McpStrategy` gates the task
calls with one protected method. It runs on every `tasks/*` call after the
owner check, before anything is read out or changed:

```typescript
class GatedMcpStrategy extends McpStrategy {
  constructor(options: McpServerOptions, private readonly audit: AuditLog) {
    super(options);
  }

  protected override async beforeTaskRequest(request: McpTaskRequest, ctx: McpContext) {
    // request.method, request.taskId, request.task (the stored task), request.inputResponses
    await this.audit.record(ctx.getUser(), request.method, request.taskId);
    if (ctx.getUser()?.readOnly) throw new ProtocolError(-32003, 'Not allowed');
  }
}
// main.ts: new GatedMcpStrategy(options, auditLog), the same as any strategy
```

`tasks/*` are not tool calls, so a Nest guard or interceptor of a tool does
not see them; this method is their gate.

A `ProtocolError` it throws goes to the client with its code and message;
anything else is `-32603` "Internal error" and goes only to the log.

## On the wire

Tasks exist only on `2026-07-28` traffic. A 2025 client cannot declare the
extension, and in 2025 `tasks/get` is a core method of another design, so a
legacy server advertises nothing of tasks and registers no `tasks/*` method;
a tool with `task` is a plain call there (`-32021` with `support: 'required'`).

| Case | Answer |
| --- | --- |
| `server/discover` | `capabilities.extensions["io.modelcontextprotocol/tasks"] = {}` when `tasks` is set or any tool has `task` |
| `tools/call` of a task tool, extension declared | `{ resultType: "task", taskId, status, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs }`, after the store has it |
| The store or `taskOwner` throws while the task is created | `-32603` "Internal error"; the error goes to the log |
| `createTask()` / `runAsTask()` for a client without the extension | `-32021` |
| `createTask()` / `runAsTask()` inside a running task | Refused: the outer task completes with `isError` |
| A plain tool returns data with `resultType: "task"` | A plain result, as before: only handles that the library made pass through |
| `tasks/*` without the extension declared | `-32021`, before the store and the hook |
| `tasks/get` of an unknown, expired or another owner's task | `-32602` "Failed to retrieve task: Task not found" |
| `tasks/update`, `tasks/cancel` (also on a terminal task) | `{ resultType: "complete" }` |
| `tasks/list`, `tasks/result` | `-32601` |

The Streamable HTTP binding needs `Mcp-Name: <taskId>` on `tasks/*`; the SDK
checks it. Status notifications (`notifications/tasks` over
`subscriptions/listen`) are optional in the spec and not sent: clients poll.
The SDK adds an empty `content: []` to the task handle of `tools/call`;
clients read `resultType` first, so it is harmless.

## Conformance

`npm run conformance:tasks` runs the official suite's ten SEP-2663 scenarios
(`@modelcontextprotocol/conformance` 0.2.0-alpha.12) twice: against one
process with the memory store, and against two processes that share a SQLite
store behind a round-robin proxy, so the requests of one task land on
different replicas. The fixture server is
[`tests/conformance/tasks-server.ts`](../tests/conformance/tasks-server.ts).
